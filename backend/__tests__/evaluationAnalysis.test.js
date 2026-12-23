const mockAnalyze = jest.fn();
const mockDeleteEvidence = jest.fn();
const mockGetUserById = jest.fn();
let mockState;

jest.mock("../lib/supabase", () => {
  const from = (table) => {
    const filters = {};
    let op = "select";
    let payload;
    const run = () => {
      if (table === "evaluation_runs") {
        if (op === "update") {
          Object.assign(mockState.runs.find((r) => r.id === filters.id), payload);
          return { error: null };
        }
        if (op === "insert") {
          const row = { id: `run-${mockState.runs.length + 1}`, created_at: new Date().toISOString(), ...payload };
          mockState.runs.push(row);
          return { data: row, error: null };
        }
        if (filters.status) {
          return {
            data: mockState.runs
              .filter((r) => r.status === filters.status)
              .map((r) => ({ analysis_version: r.ai_feedback?.analysisVersion ?? null })),
            error: null,
          };
        }
        return { data: mockState.runs.at(-1) ?? null, error: null };
      }
      if (table === "profile_scores") return { data: { total_score: mockState.score }, error: null };
      if (table === "tiers") return { data: [{ code: "t0", name: "Architect", min_score: 1800 }], error: null };
      if (table === "score_events") {
        mockState.events.push(payload);
        mockState.score += payload.points;
      }
      return { data: null, error: null };
    };
    const q = {
      select: () => q, order: () => q, limit: () => q, lte: () => q, gt: () => q,
      single: () => q, maybeSingle: () => q,
      eq: (k, v) => ((filters[k] = v), q),
      update: (p) => ((op = "update"), (payload = p), q),
      insert: (p) => ((op = "insert"), (payload = p), q),
      then: (res, rej) => Promise.resolve().then(run).then(res, rej),
    };
    return q;
  };
  return {
    supabaseAdmin: {
      from,
      rpc: async (name) =>
        name.includes("readiness")
          ? { data: { canEvaluate: true }, error: null }
          : { data: { github: { activeDays52w: 120, totalContributions52w: 1000 } }, error: null },
      auth: { admin: { getUserById: (...a) => mockGetUserById(...a) } },
    },
  };
});

jest.mock("../services/developerAnalysis/analyzeDeveloper", () => {
  const actual = jest.requireActual("../services/developerAnalysis/analyzeDeveloper");
  return {
    ...actual,
    analyzeDeveloper: (...a) => mockAnalyze(...a),
    deletePrivateEvidence: (...a) => mockDeleteEvidence(...a),
  };
});

const { getEvaluationStatus, processEvaluationRun, startEvaluation } = require("../services/evaluationService");
const {
  AnalysisUnavailableError, fitEvidence, gradeEvidence, mergeEvidence, resolveGithubLogin,
} = jest.requireActual("../services/developerAnalysis/analyzeDeveloper");
const { DIMENSIONS } = require("../services/developerAnalysis/rubric");

const PLACEMENT = 425; // 300 for 120 active days, 125 for 1,000 contributions
const OLD_RUN = { id: "old", status: "completed", score_after: 373, ai_feedback: { summary: "x" } };
const newRun = () => ({ id: "new", status: "queued", created_at: new Date().toISOString() });
const last = () => mockState.runs.at(-1);

beforeEach(() => {
  jest.restoreAllMocks();
  jest.spyOn(console, "error").mockImplementation(() => {});
  mockState = { runs: [], events: [], score: 0 };
  mockDeleteEvidence.mockReset();
  mockAnalyze.mockReset().mockResolvedValue({
    adjustment: 30,
    privateEvidenceId: "ev-1",
    feedback: { analysisVersion: "v", model: "m", summary: "ok" },
  });
});

describe("evaluation run", () => {
  test("first evaluation sets the score to placement plus AI, up or down", async () => {
    mockState.score = 900;
    mockState.runs = [newRun()];
    await processEvaluationRun("new", "p");
    expect(mockState.score).toBe(PLACEMENT + 30);
    expect(last()).toMatchObject({ status: "completed", ai_adjustment: 30, final_delta: PLACEMENT + 30 - 900 });
    expect(mockDeleteEvidence).toHaveBeenCalledWith("ev-1");
  });

  test("re-evaluation raises a lower score", async () => {
    mockState.score = 300;
    mockState.runs = [{ ...OLD_RUN }, newRun()];
    await processEvaluationRun("new", "p");
    expect(mockState.score).toBe(PLACEMENT + 30);
    expect(last().ai_feedback).toMatchObject({ isReevaluation: true, keptPreviousScore: false });
  });

  test("re-evaluation never lowers a score", async () => {
    mockState.score = 900;
    mockState.runs = [{ ...OLD_RUN }, newRun()];
    await processEvaluationRun("new", "p");
    expect(mockState.score).toBe(900);
    expect(mockState.events).toHaveLength(0);
    expect(last().ai_feedback).toMatchObject({ keptPreviousScore: true, placementScore: PLACEMENT + 30 });
  });

  test("if the AI is unavailable nothing is scored, approval is kept and a retry is allowed", async () => {
    mockState.score = 300;
    mockState.runs = [{ ...OLD_RUN }, newRun()];
    mockAnalyze.mockRejectedValue(new AnalysisUnavailableError("Try later.", new Error("HTTP 500: internal")));
    await processEvaluationRun("new", "p");
    expect(mockState.score).toBe(300);
    expect(last()).toMatchObject({ status: "failed", error_message: "Try later." });
    expect(mockDeleteEvidence).not.toHaveBeenCalled();
    expect(await getEvaluationStatus("p")).toMatchObject({ alreadyEvaluated: false, canReevaluate: true });
  });
});

describe("who can start", () => {
  test("one re-evaluation for old results, then no more", async () => {
    mockState.runs = [{ ...OLD_RUN }];
    expect(await getEvaluationStatus("p")).toMatchObject({ alreadyEvaluated: false, canReevaluate: true });
    mockState.runs.push({ id: "n", status: "completed", ai_feedback: { analysisVersion: "v" } });
    expect(await getEvaluationStatus("p")).toMatchObject({ alreadyEvaluated: true, canReevaluate: false });
    await expect(startEvaluation("p")).rejects.toMatchObject({ code: "already_evaluated" });
  });

  test("an active run is reused, an interrupted one is replaced", async () => {
    jest.spyOn(global, "setTimeout").mockImplementation(() => 0);
    mockState.runs = [newRun()];
    expect((await startEvaluation("p")).created).toBe(false);
    mockState.runs[0].updated_at = new Date(Date.now() - 11 * 60 * 1000).toISOString();
    expect((await getEvaluationStatus("p")).latestRun.status).toBe("failed");
    expect((await startEvaluation("p")).created).toBe(true);
    expect(mockState.runs[0].status).toBe("failed");
  });
});

describe("evidence", () => {
  const repo = (name, extra = {}) => ({
    repo: name,
    readme: "r".repeat(1500),
    topLevelFiles: Array(40).fill("file.js"),
    commits: { total: 50, recent: Array(15).fill({ message: "m".repeat(80) }) },
    ...extra,
  });
  const pub = {
    login: "dev",
    profile: { name: "Jane", location: "X", company: "Y", bio: "b" },
    repos: [1, 2, 3, 4, 5].map((i) => repo(`dev/${i}`)),
    notes: ["Only public repositories are included."],
  };
  const priv = { repos: [repo("private-1", { visibility: "private" })], notes: ["Private note."] };

  test("private repos come first and identity details are left out", () => {
    const merged = mergeEvidence(pub, priv);
    expect(merged.repos[0].repo).toBe("private-1");
    expect(merged.profile).toEqual({ bio: "b" });
    expect(merged.notes).toEqual(["Private note."]);
    expect(mergeEvidence(pub, null).repos).toHaveLength(5);
  });

  test("fits the budget, dropping public repos before private ones", () => {
    const merged = mergeEvidence(pub, priv);
    for (const max of [14_000, 6_000, 2_000]) {
      const fitted = fitEvidence(merged, max);
      expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(max);
      expect(fitted.repos[0].repo).toBe("private-1");
    }
    expect(fitEvidence(merged, 1e6)).toEqual(merged);
  });

  test("the login comes from the verified identity, looked up by id", async () => {
    mockGetUserById.mockResolvedValue({ data: { user: { identities: [{ provider: "github", id: "42" }] } }, error: null });
    const fetchSpy = jest.spyOn(global, "fetch").mockResolvedValue({ ok: true, json: async () => ({ login: "dev" }) });
    expect(await resolveGithubLogin("p", "t")).toBe("dev");
    expect(fetchSpy.mock.calls[0][0]).toBe("https://api.github.com/user/42");
    mockGetUserById.mockResolvedValue({ data: { user: { identities: [] } }, error: null });
    await expect(resolveGithubLogin("p", "t")).rejects.toThrow("no verified GitHub identity");
  });
});

describe("gradeEvidence", () => {
  const evidence = { repos: [{ repo: "private-1" }] };
  const good = {
    grades: Object.fromEntries(
      DIMENSIONS.map(({ key }) => [key, { grade: 4, rationale: "r", evidence: [{ repo: "private-1", detail: "d" }] }]),
    ),
    confidence: "high",
  };
  const reply = (status, content) => ({
    ok: status === 200,
    status,
    text: async () => (status === 200 ? JSON.stringify({ choices: [{ message: { content: JSON.stringify(content) } }] }) : "nope"),
  });
  const wait = jest.fn(async () => {});
  beforeEach(() => {
    process.env.GROQ_API_KEY = "k";
    wait.mockClear();
  });

  test("retries rate limits and incomplete replies", async () => {
    const f = jest.spyOn(global, "fetch")
      .mockResolvedValueOnce(reply(429))
      .mockResolvedValueOnce(reply(200, { grades: {} }))
      .mockResolvedValueOnce(reply(200, good));
    expect((await gradeEvidence(evidence, wait)).analysis.grades.craft.grade).toBe(4);
    expect(f).toHaveBeenCalledTimes(3);
    expect(wait.mock.calls.map((c) => c[0])).toEqual([30_000, 1500]);
  });

  test("gives up at once when a retry can't help", async () => {
    const f = jest.spyOn(global, "fetch").mockResolvedValue(reply(413));
    await expect(gradeEvidence(evidence, wait)).rejects.toThrow("HTTP 413");
    expect(f).toHaveBeenCalledTimes(1);
  });
});

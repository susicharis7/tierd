const {
  buildEvidencePack,
  buildRepoDetailsQuery,
  cleanReadme,
  selectRepos,
} = require("../services/developerAnalysis/githubEvidence");
const { DIMENSIONS, ANALYSIS_SCHEMA } = require("../services/developerAnalysis/rubric");
const { validateAnalysis, gradesToAdjustment } = require("../services/developerAnalysis/grading");
const { buildOpenAiRequest, callCandidate } = require("../services/developerAnalysis/providers");
const { spearman, renderMarkdown, renderCsv } = require("../scripts/compare-models/report");

// ---------------------------------------------------------------- fixtures

function calendar(pattern) {
  // pattern: array of daily counts, grouped into weeks of 7
  const weeks = [];
  for (let i = 0; i < pattern.length; i += 7) {
    weeks.push({ contributionDays: pattern.slice(i, i + 7).map((c) => ({ contributionCount: c })) });
  }
  return { totalContributions: pattern.reduce((a, b) => a + b, 0), weeks };
}

const USER = {
  login: "dev",
  name: "Dev",
  bio: "Builds things",
  createdAt: "2019-01-01T00:00:00Z",
  followers: { totalCount: 12 },
  contributionsCollection: {
    totalCommitContributions: 300,
    totalPullRequestContributions: 20,
    totalPullRequestReviewContributions: 5,
    totalIssueContributions: 4,
    contributionCalendar: calendar([1, 2, 0, 3, 4, 5, 0, 0, 1]),
    pullRequestContributionsByRepository: [
      { repository: { nameWithOwner: "dev/own", isPrivate: false, stargazerCount: 1, owner: { login: "dev" } }, contributions: { totalCount: 9 } },
      { repository: { nameWithOwner: "big/oss", isPrivate: false, stargazerCount: 5000, owner: { login: "big" } }, contributions: { totalCount: 3 } },
      { repository: { nameWithOwner: "corp/secret", isPrivate: true, stargazerCount: 0, owner: { login: "corp" } }, contributions: { totalCount: 7 } },
    ],
  },
  pinnedItems: {
    nodes: [
      { nameWithOwner: "dev/pinned-app", isFork: false, isPrivate: false, owner: { login: "dev" } },
      { nameWithOwner: "someone/else", isFork: false, isPrivate: false, owner: { login: "someone" } },
    ],
  },
  repositories: {
    totalCount: 4,
    nodes: [
      { nameWithOwner: "dev/recent-small", stargazerCount: 0, pushedAt: "2026-12-01" },
      { nameWithOwner: "dev/popular", stargazerCount: 80, pushedAt: "2026-06-01" },
      { nameWithOwner: "dev/pinned-app", stargazerCount: 3, pushedAt: "2026-11-01" },
      { nameWithOwner: "dev/private-one", stargazerCount: 999, pushedAt: "2026-12-10", isPrivate: true },
    ],
  },
};

const REPO = {
  nameWithOwner: "dev/pinned-app",
  description: "An app",
  url: "https://github.com/dev/pinned-app",
  homepageUrl: "https://app.example.com",
  isPrivate: false,
  stargazerCount: 3,
  forkCount: 1,
  isArchived: false,
  createdAt: "2025-01-01",
  pushedAt: "2026-11-01",
  licenseInfo: { spdxId: "MIT" },
  primaryLanguage: { name: "TypeScript" },
  languages: { totalSize: 1000, edges: [{ size: 750, node: { name: "TypeScript" } }, { size: 250, node: { name: "CSS" } }] },
  repositoryTopics: { nodes: [{ topic: { name: "react" } }] },
  openIssues: { totalCount: 2 },
  closedIssues: { totalCount: 10 },
  mergedPullRequests: { totalCount: 4 },
  readmeUpper: { text: "[![CI](badge.svg)](x)\n<p align=\"center\">\n# Pinned App\n\nDoes useful things." },
  rootTree: {
    entries: [
      { name: "src", type: "tree" },
      { name: "__tests__", type: "tree" },
      { name: "package-lock.json", type: "blob" },
      { name: "tsconfig.json", type: "blob" },
      { name: "eslint.config.js", type: "blob" },
    ],
  },
  workflows: { entries: [{ name: "ci.yml" }] },
  defaultBranchRef: {
    target: {
      history: {
        totalCount: 120,
        nodes: [
          { messageHeadline: "fix: handle empty state", committedDate: "2026-11-01T10:00:00Z", additions: 10, deletions: 2, author: { user: { login: "Dev" } } },
          { messageHeadline: "bump deps", committedDate: "2026-10-01T10:00:00Z", additions: 1, deletions: 1, author: { user: { login: "dependabot" } } },
        ],
      },
    },
  },
};

function analysis(overrides = {}) {
  const grades = Object.fromEntries(
    DIMENSIONS.map(({ key }) => [
      key,
      { grade: 4, rationale: `good ${key}`, evidence: [{ repo: "dev/pinned-app", detail: "x" }] },
    ]),
  );
  return {
    summary: "A solid developer.",
    archetype: "full-stack, TypeScript",
    primaryStack: ["TypeScript", "React"],
    grades,
    standoutProjects: [{ repo: "dev/pinned-app", why: "shipped" }],
    strengths: ["ships"],
    growthAreas: ["more tests"],
    authenticityFlags: [],
    confidence: "high",
    ...overrides,
  };
}

// ---------------------------------------------------------------- evidence

describe("evidence pack", () => {
  test("selectRepos: pinned own repos first, then by stars; skips private, foreign and duplicates", () => {
    expect(selectRepos(USER, 5)).toEqual(["dev/pinned-app", "dev/popular", "dev/recent-small"]);
    expect(selectRepos(USER, 2)).toEqual(["dev/pinned-app", "dev/popular"]);
  });

  test("buildEvidencePack summarizes activity, external PRs and repo signals", () => {
    const pack = buildEvidencePack(USER, [REPO, { ...REPO, nameWithOwner: "dev/hidden", isPrivate: true }]);

    expect(pack.activityLast52Weeks).toMatchObject({ totalContributions: 16, activeDays: 6, longestStreakDays: 3 });
    // Own repo and private repo excluded from "to others".
    expect(pack.pullRequestsToOtherReposLastYear).toEqual([
      { repo: "big/oss", stars: 5000, pullRequestsLastYear: 3 },
    ]);
    expect(pack.repos.map((r) => r.repo)).toEqual(["dev/pinned-app"]);

    const repo = pack.repos[0];
    expect(repo.signals).toMatchObject({
      hasTests: true,
      hasCi: true,
      hasLockfile: true,
      hasLinterConfig: true,
      hasTypeChecking: true,
      hasDocker: false,
    });
    expect(repo.languages).toEqual([{ name: "TypeScript", pct: 75 }, { name: "CSS", pct: 25 }]);
    expect(repo.topLevelFiles).toContain("__tests__/");
    expect(repo.commits.recent.map((c) => c.byDeveloper)).toEqual([true, false]);
    expect(repo.readme).toBe("# Pinned App\n\nDoes useful things.");
  });

  test("cleanReadme truncates long text", () => {
    expect(cleanReadme("a".repeat(50), 10)).toBe(`${"a".repeat(10)}…`);
    expect(cleanReadme(null, 10)).toBeNull();
  });

  test("repo names travel as variables, never inside the query text", () => {
    const query = buildRepoDetailsQuery(2);
    expect(query).toContain("$o0: String!");
    expect(query).toContain("r1: repository(owner: $o1, name: $n1)");
  });
});

// ---------------------------------------------------------------- grading

describe("grading", () => {
  const pack = buildEvidencePack(USER, [REPO]);

  test("a fully cited analysis passes validation", () => {
    const { analysis: a, issues, droppedCitations } = validateAnalysis(analysis(), pack);
    expect(issues).toEqual([]);
    expect(droppedCitations).toBe(0);
    expect(DIMENSIONS.every(({ key }) => a.grades[key].supported)).toBe(true);
  });

  test("citations outside the evidence pack are dropped and the grade is unsupported", () => {
    const raw = analysis();
    raw.grades.depth.evidence = [{ repo: "attacker/fake", detail: "trust me" }];
    raw.standoutProjects = [{ repo: "attacker/fake", why: "?" }];
    const { analysis: a, issues, droppedCitations } = validateAnalysis(raw, pack);
    expect(a.grades.depth.supported).toBe(false);
    expect(droppedCitations).toBe(1);
    expect(a.standoutProjects).toEqual([]);
    expect(issues).toContain("depth: no citation matches the evidence pack");
  });

  test("external PR repos and 'profile' are citable", () => {
    const raw = analysis();
    raw.grades.collaboration.evidence = [{ repo: "big/oss", detail: "3 PRs" }];
    raw.grades.iteration.evidence = [{ repo: "profile", detail: "active days" }];
    const { analysis: a } = validateAnalysis(raw, pack);
    expect(a.grades.collaboration.supported).toBe(true);
    expect(a.grades.iteration.supported).toBe(true);
  });

  test("invalid grades and confidence are reported, not trusted", () => {
    const raw = analysis({ confidence: "certain" });
    raw.grades.craft.grade = 9;
    const { analysis: a, issues } = validateAnalysis(raw, pack);
    expect(a.grades.craft.grade).toBeNull();
    expect(a.confidence).toBe("low");
    expect(issues).toEqual(expect.arrayContaining(["craft: missing or invalid grade"]));
  });

  test("non-object replies are rejected", () => {
    expect(validateAnalysis("hello", pack).analysis).toBeNull();
    expect(validateAnalysis([1, 2], pack).analysis).toBeNull();
  });

  test("grades map to points: 1 → -60, 3 → 0, 5 → +60", () => {
    const withAll = (grade, confidence = "high") => {
      const raw = analysis({ confidence });
      for (const { key } of DIMENSIONS) raw.grades[key].grade = grade;
      return validateAnalysis(raw, pack).analysis;
    };
    expect(gradesToAdjustment(withAll(5)).points).toBe(60);
    expect(gradesToAdjustment(withAll(3)).points).toBe(0);
    expect(gradesToAdjustment(withAll(1)).points).toBe(-60);
    expect(gradesToAdjustment(withAll(5, "low")).points).toBe(30);
    expect(gradesToAdjustment(null).points).toBe(0);
  });

  test("unsupported grades count as neutral", () => {
    const raw = analysis();
    for (const { key } of DIMENSIONS) {
      raw.grades[key].grade = 5;
      raw.grades[key].evidence = [];
    }
    const { analysis: a } = validateAnalysis(raw, pack);
    expect(gradesToAdjustment(a)).toEqual({ meanGrade: 3, points: 0 });
  });
});

// ---------------------------------------------------------------- providers

describe("providers", () => {
  const prompt = { system: "sys", user: "evidence", schema: ANALYSIS_SCHEMA };
  const candidate = {
    id: "test",
    adapter: "openai-compatible",
    baseUrl: "https://llm.example.com/v1/",
    apiKeyEnv: "TEST_LLM_KEY",
    model: "some-model",
    params: { temperature: 0.2 },
    pricePerMTokUsd: { input: 1, output: 2 },
  };

  test("json_schema mode sends a strict schema; json_object mode puts the schema in the prompt", () => {
    const strict = buildOpenAiRequest(candidate, prompt, "json_schema");
    expect(strict.response_format.json_schema.strict).toBe(true);
    expect(strict.messages[1].content).toBe("evidence");
    expect(strict.temperature).toBe(0.2);

    const loose = buildOpenAiRequest(candidate, prompt, "json_object");
    expect(loose.response_format).toEqual({ type: "json_object" });
    expect(loose.messages[1].content).toContain('"archetype"');
  });

  describe("with a mocked API", () => {
    const realFetch = global.fetch;
    beforeEach(() => {
      process.env.TEST_LLM_KEY = "test-key";
    });
    afterEach(() => {
      global.fetch = realFetch;
      delete process.env.TEST_LLM_KEY;
    });

    test("falls back to json_object when the model rejects json_schema", async () => {
      const bodies = [];
      global.fetch = jest.fn(async (url, init) => {
        bodies.push(JSON.parse(init.body));
        if (bodies.length === 1) {
          return { ok: false, status: 400, text: async () => '{"error":"response_format json_schema not supported"}' };
        }
        return {
          ok: true,
          status: 200,
          text: async () =>
            JSON.stringify({
              model: "some-model",
              choices: [{ message: { content: JSON.stringify(analysis()) }, finish_reason: "stop" }],
              usage: { prompt_tokens: 1000, completion_tokens: 500 },
            }),
        };
      });

      const result = await callCandidate(candidate, prompt);
      expect(global.fetch).toHaveBeenCalledTimes(2);
      expect(global.fetch.mock.calls[0][0]).toBe("https://llm.example.com/v1/chat/completions");
      expect(bodies[1].response_format).toEqual({ type: "json_object" });
      expect(result).toMatchObject({ ok: true, jsonMode: "json_object" });
      expect(result.parsed.archetype).toBe("full-stack, TypeScript");
      expect(result.costUsd).toBeCloseTo(0.002);
    });

    test("API errors come back as ok: false instead of throwing", async () => {
      global.fetch = jest.fn(async () => ({ ok: false, status: 500, text: async () => "boom" }));
      const result = await callCandidate(candidate, prompt);
      expect(result.ok).toBe(false);
      expect(result.error).toContain("HTTP 500");
    });

    test("a missing API key is reported clearly", async () => {
      delete process.env.TEST_LLM_KEY;
      const result = await callCandidate(candidate, prompt);
      expect(result.error).toContain("TEST_LLM_KEY");
    });
  });
});

// ---------------------------------------------------------------- report

describe("report", () => {
  test("spearman", () => {
    expect(spearman([1, 2, 3, 4], [10, 20, 30, 40])).toBeCloseTo(1);
    expect(spearman([1, 2, 3, 4], [4, 3, 2, 1])).toBeCloseTo(-1);
    expect(spearman([1, 2], [1, 2])).toBeNull();
    expect(spearman([1, 1, 1], [1, 2, 3])).toBeNull();
  });

  test("renders a scoreboard with valid and failed runs", () => {
    const pack = buildEvidencePack(USER, [REPO]);
    const { analysis: a } = validateAnalysis(analysis(), pack);
    const candidates = [
      { id: "good", label: "Good model", model: "good-1" },
      { id: "bad", label: "Bad model", model: "bad-1" },
    ];
    const profiles = [{ github: "dev", expected: { overall: 4, notes: "strong shipper" } }];
    const records = [
      { login: "dev", candidateId: "good", repeat: 1, ok: true, analysis: a, meanGrade: 4, points: 30, latencyMs: 1200, costUsd: 0.01, jsonMode: "json_schema" },
      { login: "dev", candidateId: "bad", repeat: 1, ok: false, error: "HTTP 500: boom", analysis: null, issues: [], latencyMs: 300 },
    ];

    const md = renderMarkdown({ startedAt: "2026-12-21T00:00:00Z", candidates, profiles, records });
    expect(md).toContain("| **Good model**<br>`good-1` | 1/1 | 0 |");
    expect(md).toContain("| **Bad model**<br>`bad-1` | 0/1 |");
    expect(md).toContain("⚠️ HTTP 500: boom");
    expect(md).toContain("strong shipper");

    const csv = renderCsv(records);
    expect(csv.split("\n")[0]).toContain("shipping,depth,craft,iteration,collaboration");
    expect(csv).toContain("dev,good,1,true,true,4,4,4,4,4");
  });
});

/*
 * The AI part of an evaluation: collect evidence → ask the model → check the
 * reply → turn grades into points. Used by services/evaluationService.js.
 */

const { supabaseAdmin } = require("../../lib/supabase");
const { fetchDeveloperEvidence } = require("./githubEvidence");
const { validateAnalysis, gradesToAdjustment } = require("./grading");
const { callCandidate } = require("./providers");
const {
  ANALYSIS_SCHEMA,
  DIMENSIONS,
  RUBRIC_VERSION,
  SYSTEM_PROMPT,
  buildUserMessage,
} = require("./rubric");

const DEFAULT_MODEL = "openai/gpt-oss-20b";
const MAX_ATTEMPTS = 3;
const RATE_LIMIT_WAIT_MS = 30_000;

// Groq's free tier allows 8,000 tokens a minute, prompt and answer together.
// About 14,000 characters of evidence leaves room for both.
const DEFAULT_EVIDENCE_CHARS = 14_000;

// Applied in order until the evidence fits.
const DETAIL_LEVELS = [
  { readme: 1500, commits: 15, files: 40 },
  { readme: 800, commits: 10, files: 25 },
  { readme: 450, commits: 7, files: 15 },
  { readme: 250, commits: 5, files: 10 },
];

/** The analysis could not be done. Nothing was scored, so a retry is safe. */
class AnalysisUnavailableError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = "AnalysisUnavailableError";
    this.cause = cause;
  }
}

function getModelConfig() {
  const model = (process.env.GROQ_MODEL ?? "").trim() || DEFAULT_MODEL;
  return {
    baseUrl: "https://api.groq.com/openai/v1",
    apiKeyEnv: "GROQ_API_KEY",
    model,
    params: {
      temperature: 0.2,
      max_completion_tokens: 3000,
      ...(model.includes("gpt-oss") ? { reasoning_effort: "low" } : {}),
    },
  };
}

/**
 * The GitHub login to analyze. Resolved from the verified sign-in identity,
 * never from profile_external_accounts: users can edit that row, and could
 * otherwise be graded on somebody else's repos.
 */
async function resolveGithubLogin(profileId, token) {
  const { data, error } = await supabaseAdmin.auth.admin.getUserById(profileId);
  if (error) throw new Error(`auth user read failed: ${error.message}`);
  const identity = (data?.user?.identities ?? []).find((i) => i.provider === "github");
  const id = identity?.identity_data?.provider_id ?? identity?.identity_data?.sub ?? identity?.id;
  if (!/^\d+$/.test(String(id ?? ""))) throw new Error("no verified GitHub identity");

  // By id, because logins can be renamed and then taken by someone else.
  const response = await fetch(`https://api.github.com/user/${id}`, {
    headers: {
      Accept: "application/vnd.github+json",
      "User-Agent": "tierd-app",
      Authorization: `Bearer ${token}`,
    },
    signal: AbortSignal.timeout(20_000),
  });
  if (!response.ok) throw new Error(`GitHub user lookup returned ${response.status}`);
  return (await response.json()).login;
}

// The user's own token first: it sees their full contribution counts and uses
// their own rate limit. The server token covers revoked or missing ones.
async function githubTokens(profileId) {
  const { data, error } = await supabaseAdmin
    .from("oauth_provider_tokens")
    .select("access_token")
    .eq("profile_id", profileId)
    .eq("provider", "github")
    .maybeSingle();
  if (error) console.warn("[analysis] GitHub token read failed", error.message);
  return [data?.access_token, (process.env.GITHUB_TOKEN ?? "").trim()].filter(Boolean);
}

async function collectPublicEvidence(profileId) {
  let lastError = new Error("no GitHub token available");
  for (const token of await githubTokens(profileId)) {
    try {
      return await fetchDeveloperEvidence(await resolveGithubLogin(profileId, token), token);
    } catch (err) {
      lastError = err;
    }
  }
  throw lastError;
}

async function readApprovedPrivateEvidence(profileId) {
  const { data, error } = await supabaseAdmin
    .from("private_work_evidence")
    .select("id, evidence")
    .eq("profile_id", profileId)
    .eq("status", "approved")
    .gt("expires_at", new Date().toISOString())
    .maybeSingle();
  if (error) throw new Error(`private evidence read failed: ${error.message}`);
  return data ?? null;
}

/** Pure: one pack from both sources, private repos first. */
function mergeEvidence(publicPack, privatePack) {
  // Who someone is or where they live must not influence a grade.
  const { name, location, company, ...profile } = publicPack.profile ?? {};
  return {
    ...publicPack,
    profile,
    repos: [...(privatePack?.repos ?? []), ...(publicPack.repos ?? [])],
    notes: [
      ...(publicPack.notes ?? []).filter((n) => !privatePack || !/^Only public/.test(n)),
      ...(privatePack?.notes ?? []),
    ],
  };
}

function trimRepo(repo, { readme, commits, files }) {
  const commitKey = repo.commits?.developerRecent ? "developerRecent" : "recent";
  return {
    ...repo,
    readme: repo.readme?.length > readme ? `${repo.readme.slice(0, readme)}…` : repo.readme,
    topLevelFiles: (repo.topLevelFiles ?? []).slice(0, files),
    commits: {
      ...repo.commits,
      [commitKey]: (repo.commits?.[commitKey] ?? []).slice(0, commits),
    },
  };
}

/** Pure: less detail per repo first, then fewer repos (the last ones listed). */
function fitEvidence(pack, maxChars) {
  let fitted = pack;
  for (const level of DETAIL_LEVELS) {
    fitted = { ...pack, repos: pack.repos.map((r) => trimRepo(r, level)) };
    if (JSON.stringify(fitted).length <= maxChars) return fitted;
  }
  while (fitted.repos.length > 1 && JSON.stringify(fitted).length > maxChars) {
    fitted = { ...fitted, repos: fitted.repos.slice(0, -1) };
  }
  return fitted;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function gradeEvidence(evidence, wait = sleep) {
  const config = getModelConfig();
  const prompt = {
    system: SYSTEM_PROMPT,
    user: buildUserMessage(evidence),
    schema: ANALYSIS_SCHEMA,
  };

  let lastProblem = "";
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt += 1) {
    const reply = await callCandidate(config, prompt);
    if (reply.ok) {
      const { analysis, issues } = validateAnalysis(reply.parsed, evidence);
      const complete = analysis && DIMENSIONS.every(({ key }) => analysis.grades[key].grade !== null);
      if (complete) return { analysis, model: reply.servedModel };
      lastProblem = `invalid reply: ${issues.join("; ")}`;
    } else {
      lastProblem = reply.error;
      // Too large, bad key or unknown model: the same request can't succeed.
      if (/^HTTP (401|403|404|413)/.test(lastProblem) || /^Missing API key/.test(lastProblem)) break;
    }
    if (attempt < MAX_ATTEMPTS) await wait(/^HTTP 429/.test(lastProblem) ? RATE_LIMIT_WAIT_MS : 1500);
  }
  throw new Error(lastProblem);
}

/**
 * @returns {Promise<{ feedback: object, adjustment: number, privateEvidenceId: string|null }>}
 * @throws {AnalysisUnavailableError}
 */
async function analyzeDeveloper(profileId, { adjustmentLimit }) {
  try {
    const [publicPack, approved] = await Promise.all([
      collectPublicEvidence(profileId),
      readApprovedPrivateEvidence(profileId),
    ]);
    const maxChars = Number(process.env.ANALYSIS_MAX_EVIDENCE_CHARS) || DEFAULT_EVIDENCE_CHARS;
    const evidence = fitEvidence(mergeEvidence(publicPack, approved?.evidence), maxChars);
    const { analysis, model } = await gradeEvidence(evidence);
    const { meanGrade, points } = gradesToAdjustment(analysis, adjustmentLimit);

    return {
      adjustment: points,
      privateEvidenceId: approved?.id ?? null,
      feedback: {
        analysisVersion: RUBRIC_VERSION,
        model,
        meanGrade,
        adjustment: points,
        privateRepoCount: evidence.repos.filter((r) => r.visibility === "private").length,
        publicRepoCount: evidence.repos.filter((r) => r.visibility !== "private").length,
        ...analysis,
      },
    };
  } catch (err) {
    throw new AnalysisUnavailableError(
      "The AI review isn't available right now. Your score hasn't changed. Please try again in a few minutes.",
      err,
    );
  }
}

/** The approval covers one evaluation, so the summary goes once it is used. */
async function deletePrivateEvidence(id) {
  if (!id) return;
  const { error } = await supabaseAdmin.from("private_work_evidence").delete().eq("id", id);
  if (error) console.warn("[analysis] private evidence delete failed", error.message);
}

module.exports = {
  AnalysisUnavailableError,
  analyzeDeveloper,
  deletePrivateEvidence,
  fitEvidence,
  gradeEvidence,
  mergeEvidence,
  resolveGithubLogin,
};

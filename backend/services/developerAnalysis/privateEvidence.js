/*
 * Evidence about private repos the user picked, in the same shape as the
 * public pack (githubEvidence.js) but with less in it:
 * - repos are called "private-1", "private-2", ... and have no links
 * - repo and owner names, emails and likely secrets are removed from text
 * - only the developer's own commits are included, never colleagues'
 *
 * Redaction is best effort. The user reviews the result before it is used.
 */

const { runGraphQL } = require("../../lib/github");
const { DEFAULT_LIMITS, summarizeRepo } = require("./githubEvidence");

// The app only has "contents" and "metadata" access, so issues and pull
// requests are left out: asking for them would fail the whole query.
const PRIVATE_REPO_QUERY = `
  query PrivateRepo($owner: String!, $name: String!, $author: ID!) {
    repository(owner: $owner, name: $name) {
      databaseId
      description
      homepageUrl
      stargazerCount
      forkCount
      isArchived
      createdAt
      pushedAt
      licenseInfo { spdxId }
      primaryLanguage { name }
      languages(first: 6, orderBy: { field: SIZE, direction: DESC }) {
        totalSize
        edges { size node { name } }
      }
      repositoryTopics(first: 8) { nodes { topic { name } } }
      readmeUpper: object(expression: "HEAD:README.md") { ... on Blob { text } }
      readmeLower: object(expression: "HEAD:readme.md") { ... on Blob { text } }
      rootTree: object(expression: "HEAD:") { ... on Tree { entries { name type } } }
      workflows: object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name } } }
      defaultBranchRef {
        target {
          ... on Commit {
            everyone: history(first: 1) { totalCount }
            history(first: 20, author: { id: $author }) {
              totalCount
              nodes {
                messageHeadline
                committedDate
                additions
                deletions
                author { user { login } }
              }
            }
          }
        }
      }
    }
  }
`;

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\b(gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g,
  /\b(sk|pk|rk|gsk)[-_][A-Za-z0-9_-]{16,}/g,
  /\bxox[abeoprs]-[A-Za-z0-9-]{10,}/g,
  /\b(AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}(\.[A-Za-z0-9_-]+)?/g,
];
const URL_CREDENTIALS = /(\b[a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi;
const ASSIGNED_SECRET =
  /\b([A-Za-z0-9_-]*(?:password|passwd|secret|token|api[_-]?key|access[_-]?key))(["']?\s*[:=]\s*)(["']?)[^\s"']{6,}\3/gi;
const EMAIL = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// "my-cool-app" is also written "My Cool App", "myCoolApp" or "My \"Cool\" App",
// so allow a few separators, or none, between the words of a name.
function looseNamePattern(name) {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  return words.length > 0 ? words.map(escapeRegExp).join("[^A-Za-z0-9]{0,4}") : escapeRegExp(name);
}

function createRedactor(fullNames) {
  const names = new Set();
  for (const fullName of fullNames) {
    const [owner, name] = fullName.split("/");
    names.add(fullName);
    // Very short names ("ui", "api") would blank out ordinary words.
    for (const part of [owner, name]) if (part.length >= 4) names.add(part);
  }
  const namePatterns = [...names]
    .sort((a, b) => b.length - a.length)
    .map((n) => new RegExp(`(?<![A-Za-z0-9])${looseNamePattern(n)}(?![A-Za-z0-9])`, "gi"));

  return (text) => {
    if (typeof text !== "string") return text;
    let out = text;
    for (const pattern of SECRET_PATTERNS) out = out.replace(pattern, "[removed]");
    out = out
      .replace(URL_CREDENTIALS, "$1[removed]@")
      .replace(ASSIGNED_SECRET, "$1$2[removed]")
      .replace(EMAIL, "[email]");
    for (const pattern of namePatterns) out = out.replace(pattern, "[name]");
    return out;
  };
}

/** Pure: one GraphQL repository → what the AI may see about it. */
function summarizePrivateRepo(repo, { alias, login, fullName, redact }, limits = DEFAULT_LIMITS) {
  // Redact before summarizing: truncation could cut a secret in half and
  // leave a piece that no pattern recognizes.
  const target = repo.defaultBranchRef?.target;
  const cleanBlob = (blob) => (blob?.text ? { text: redact(blob.text) } : null);
  const cleanEntries = (tree) => ({
    entries: (tree?.entries ?? []).map((e) => ({ ...e, name: redact(e.name) })),
  });
  const summary = summarizeRepo(
    {
      ...repo,
      nameWithOwner: alias,
      url: null,
      homepageUrl: null,
      description: redact(repo.description),
      repositoryTopics: {
        nodes: (repo.repositoryTopics?.nodes ?? []).map((n) => ({
          topic: { name: redact(n.topic?.name) },
        })),
      },
      readmeUpper: cleanBlob(repo.readmeUpper),
      readmeLower: cleanBlob(repo.readmeLower),
      rootTree: cleanEntries(repo.rootTree),
      workflows: cleanEntries(repo.workflows),
      defaultBranchRef: {
        target: {
          history: {
            ...target?.history,
            nodes: (target?.history?.nodes ?? []).map((c) => ({
              ...c,
              messageHeadline: redact(c.messageHeadline),
            })),
          },
        },
      },
    },
    login,
    limits,
  );

  // Unknown is not zero: the app can't read these.
  const { url, homepage, issues, mergedPullRequests, commits, ...rest } = summary;
  return {
    ...rest,
    visibility: "private",
    ownedByDeveloper: fullName.split("/")[0].toLowerCase() === login.toLowerCase(),
    hasHomepage: Boolean(repo.homepageUrl),
    commits: {
      byDeveloperTotal: commits.total,
      byEveryoneTotal: target?.everyone?.totalCount ?? 0,
      developerRecent: commits.recent.map(({ byDeveloper, ...commit }) => commit),
    },
  };
}

// GitHub sometimes answers a valid query with a short-lived 502, 503 or 504.
async function queryWithRetry(token, variables, attempts = 3) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runGraphQL(token, PRIVATE_REPO_QUERY, variables);
    } catch (err) {
      if (attempt >= attempts || !/returned 50[234]\b/.test(err?.message ?? "")) throw err;
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
}

/**
 * @param {Array<{ repoId: number, fullName: string, token: string }>} repos
 * @param {{ login: string, nodeId: string }} developer
 */
async function fetchPrivateEvidence(repos, developer) {
  const redact = createRedactor(repos.map((r) => r.fullName));
  const summaries = await Promise.all(
    repos.map(async ({ repoId, fullName, token }, index) => {
      const [owner, name] = fullName.split("/");
      const data = await queryWithRetry(token, {
        owner,
        name,
        author: developer.nodeId,
      });
      // The name could point at a different repo by now (renamed or replaced).
      if (!data?.repository || Number(data.repository.databaseId) !== Number(repoId)) {
        throw new Error("A selected repository is no longer available.");
      }
      return summarizePrivateRepo(data.repository, {
        alias: `private-${index + 1}`,
        login: developer.login,
        fullName,
        redact,
      });
    }),
  );

  return {
    repos: summaries,
    notes: [
      "Private repositories the developer chose to share. Names are replaced and some details removed.",
      "Issue and pull request counts are not available for private repositories.",
      "Only the developer's own commits are listed.",
    ],
  };
}

module.exports = { createRedactor, fetchPrivateEvidence, summarizePrivateRepo };

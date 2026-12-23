/*
 * Collects an "evidence pack" about a developer from their PUBLIC GitHub
 * activity: a compact, size-bounded JSON summary the AI analysis reads.
 *
 * Two GraphQL calls per developer: an overview (profile, contribution totals,
 * repo list), then one batched query with the details of the repos picked
 * for analysis. Private repos are always skipped, even when the token could
 * read them: their code must not be sent to a third-party model.
 */

const { runGraphQL } = require("../../lib/github");

const DEFAULT_LIMITS = Object.freeze({
  maxRepos: 5,
  readmeChars: 1500,
  commitSample: 15,
  commitMessageChars: 100,
  topLevelEntries: 40,
  bioChars: 200,
  externalRepos: 10,
});

const OVERVIEW_QUERY = `
  query DeveloperOverview($login: String!) {
    user(login: $login) {
      login
      name
      bio
      company
      location
      websiteUrl
      createdAt
      followers { totalCount }
      contributionsCollection {
        totalCommitContributions
        totalPullRequestContributions
        totalPullRequestReviewContributions
        totalIssueContributions
        contributionCalendar {
          totalContributions
          weeks { contributionDays { contributionCount } }
        }
        pullRequestContributionsByRepository(maxRepositories: 25) {
          repository { nameWithOwner isPrivate stargazerCount owner { login } }
          contributions(first: 1) { totalCount }
        }
      }
      pinnedItems(first: 6, types: REPOSITORY) {
        nodes {
          ... on Repository {
            nameWithOwner isFork isPrivate stargazerCount pushedAt owner { login }
          }
        }
      }
      repositories(
        first: 40
        ownerAffiliations: OWNER
        isFork: false
        privacy: PUBLIC
        orderBy: { field: PUSHED_AT, direction: DESC }
      ) {
        totalCount
        nodes { nameWithOwner isPrivate stargazerCount pushedAt }
      }
    }
  }
`;

const REPO_FRAGMENT = `
  fragment RepoDetail on Repository {
    nameWithOwner
    description
    url
    homepageUrl
    isPrivate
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
    openIssues: issues(states: OPEN, first: 1) { totalCount }
    closedIssues: issues(states: CLOSED, first: 1) { totalCount }
    mergedPullRequests: pullRequests(states: MERGED, first: 1) { totalCount }
    readmeUpper: object(expression: "HEAD:README.md") { ... on Blob { text } }
    readmeLower: object(expression: "HEAD:readme.md") { ... on Blob { text } }
    rootTree: object(expression: "HEAD:") { ... on Tree { entries { name type } } }
    workflows: object(expression: "HEAD:.github/workflows") { ... on Tree { entries { name } } }
    defaultBranchRef {
      target {
        ... on Commit {
          history(first: 20) {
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
`;

function buildRepoDetailsQuery(count) {
  const vars = [];
  const fields = [];
  for (let i = 0; i < count; i += 1) {
    vars.push(`$o${i}: String!`, `$n${i}: String!`);
    fields.push(`r${i}: repository(owner: $o${i}, name: $n${i}) { ...RepoDetail }`);
  }
  return `${REPO_FRAGMENT}\nquery RepoDetails(${vars.join(", ")}) {\n  ${fields.join("\n  ")}\n}`;
}

function truncate(text, max) {
  if (typeof text !== "string") return null;
  const clean = text.trim();
  if (!clean) return null;
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

// Drop badges, images and HTML so the README budget goes to actual prose.
function cleanReadme(text, max) {
  if (typeof text !== "string") return null;
  const lines = text
    .split("\n")
    .filter((line) => !/^\s*(\[!\[|!\[|<img|<p align|<a href|<\/?(div|p|a|br|picture|source)\b)/i.test(line))
    .map((line) => line.replace(/<[^>]+>/g, "").trimEnd());
  const collapsed = lines.join("\n").replace(/\n{3,}/g, "\n\n");
  return truncate(collapsed, max);
}

const TEST_DIR = /^(test|tests|__tests__|spec|specs|e2e|cypress|playwright|testing)$/i;
const TEST_FILE = /(jest|vitest|playwright|cypress|karma|mocha)\.config\.|^pytest\.ini$|^conftest\.py$|^phpunit\.xml|^\.mocharc/i;
const CI_FILE = /^(\.gitlab-ci\.yml|\.circleci|\.travis\.yml|azure-pipelines\.yml|Jenkinsfile|\.buildkite)$/i;
const LOCK_FILE = /^(package-lock\.json|yarn\.lock|pnpm-lock\.yaml|bun\.lockb?|poetry\.lock|uv\.lock|Pipfile\.lock|Cargo\.lock|go\.sum|Gemfile\.lock|composer\.lock)$/i;
const LINT_FILE = /^(\.eslintrc|eslint\.config\.|\.prettierrc|prettier\.config\.|biome\.json|ruff\.toml|\.flake8|\.golangci|\.rubocop|rustfmt\.toml|\.editorconfig)/i;
const DOCKER_FILE = /^(Dockerfile|docker-compose\.ya?ml|compose\.ya?ml)$/i;
const TYPES_FILE = /^(tsconfig\.json|mypy\.ini|pyrightconfig\.json)$/i;

function detectRepoSignals(entries, workflowEntries) {
  const names = entries.map((e) => e.name);
  const workflows = workflowEntries.map((e) => e.name);
  return {
    hasTests: entries.some(
      (e) => (e.type === "tree" && TEST_DIR.test(e.name)) || TEST_FILE.test(e.name),
    ),
    hasCi: workflows.length > 0 || names.some((n) => CI_FILE.test(n)),
    ciWorkflows: workflows.slice(0, 8),
    hasLockfile: names.some((n) => LOCK_FILE.test(n)),
    hasLinterConfig: names.some((n) => LINT_FILE.test(n)),
    hasDocker: names.some((n) => DOCKER_FILE.test(n)),
    hasTypeChecking: names.some((n) => TYPES_FILE.test(n)),
  };
}

function activeDaysFromCalendar(calendar) {
  let active = 0;
  let longest = 0;
  let current = 0;
  for (const week of calendar?.weeks ?? []) {
    for (const day of week?.contributionDays ?? []) {
      if ((day?.contributionCount ?? 0) > 0) {
        active += 1;
        current += 1;
        longest = Math.max(longest, current);
      } else {
        current = 0;
      }
    }
  }
  return { activeDays: active, longestStreakDays: longest };
}

/**
 * Picks the repos to analyze: pinned repos the user owns first (they chose
 * to show those), then their most-starred, most-recently-pushed public repos.
 */
function selectRepos(user, maxRepos) {
  const login = user.login.toLowerCase();
  const picked = [];
  const seen = new Set();
  const add = (repo) => {
    if (!repo?.nameWithOwner || repo.isPrivate || repo.isFork) return;
    const key = repo.nameWithOwner.toLowerCase();
    if (seen.has(key) || !key.startsWith(`${login}/`)) return;
    seen.add(key);
    picked.push(repo.nameWithOwner);
  };

  for (const repo of user.pinnedItems?.nodes ?? []) add(repo);

  const owned = [...(user.repositories?.nodes ?? [])].sort(
    (a, b) =>
      (b.stargazerCount ?? 0) - (a.stargazerCount ?? 0) ||
      String(b.pushedAt ?? "").localeCompare(String(a.pushedAt ?? "")),
  );
  for (const repo of owned) add(repo);

  return picked.slice(0, maxRepos);
}

function summarizeRepo(repo, login, limits) {
  const entries = repo.rootTree?.entries ?? [];
  const workflows = repo.workflows?.entries ?? [];
  const history = repo.defaultBranchRef?.target?.history;
  const totalSize = repo.languages?.totalSize || 0;
  const lowerLogin = login.toLowerCase();

  return {
    repo: repo.nameWithOwner,
    url: repo.url,
    description: truncate(repo.description, 300),
    homepage: truncate(repo.homepageUrl, 200),
    stars: repo.stargazerCount ?? 0,
    forks: repo.forkCount ?? 0,
    archived: Boolean(repo.isArchived),
    createdAt: repo.createdAt,
    lastPushAt: repo.pushedAt,
    license: repo.licenseInfo?.spdxId ?? null,
    primaryLanguage: repo.primaryLanguage?.name ?? null,
    languages: (repo.languages?.edges ?? []).map((edge) => ({
      name: edge.node?.name,
      pct: totalSize ? Math.round((edge.size / totalSize) * 100) : null,
    })),
    topics: (repo.repositoryTopics?.nodes ?? []).map((n) => n.topic?.name).filter(Boolean),
    issues: {
      open: repo.openIssues?.totalCount ?? 0,
      closed: repo.closedIssues?.totalCount ?? 0,
    },
    mergedPullRequests: repo.mergedPullRequests?.totalCount ?? 0,
    signals: detectRepoSignals(entries, workflows),
    topLevelFiles: entries.slice(0, limits.topLevelEntries).map((e) =>
      e.type === "tree" ? `${e.name}/` : e.name,
    ),
    readme: cleanReadme(repo.readmeUpper?.text ?? repo.readmeLower?.text, limits.readmeChars),
    commits: {
      total: history?.totalCount ?? 0,
      recent: (history?.nodes ?? []).slice(0, limits.commitSample).map((c) => ({
        date: c.committedDate?.slice(0, 10) ?? null,
        message: truncate(c.messageHeadline, limits.commitMessageChars),
        additions: c.additions ?? 0,
        deletions: c.deletions ?? 0,
        byDeveloper: (c.author?.user?.login ?? "").toLowerCase() === lowerLogin,
      })),
    },
  };
}

/**
 * Pure: turns the two GraphQL payloads into the evidence pack.
 * Kept separate from the fetching so it can be unit-tested.
 */
function buildEvidencePack(user, repoDetails, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const login = user.login;
  const collection = user.contributionsCollection ?? {};
  const { activeDays, longestStreakDays } = activeDaysFromCalendar(collection.contributionCalendar);

  const externalPullRequests = (collection.pullRequestContributionsByRepository ?? [])
    .filter(
      (entry) =>
        entry?.repository &&
        !entry.repository.isPrivate &&
        (entry.repository.owner?.login ?? "").toLowerCase() !== login.toLowerCase(),
    )
    .slice(0, limits.externalRepos)
    .map((entry) => ({
      repo: entry.repository.nameWithOwner,
      stars: entry.repository.stargazerCount ?? 0,
      pullRequestsLastYear: entry.contributions?.totalCount ?? 0,
    }));

  return {
    login,
    profile: {
      name: truncate(user.name, 100),
      bio: truncate(user.bio, limits.bioChars),
      company: truncate(user.company, 100),
      location: truncate(user.location, 100),
      website: truncate(user.websiteUrl, 200),
      accountCreatedAt: user.createdAt,
      followers: user.followers?.totalCount ?? 0,
      publicOwnedRepos: user.repositories?.totalCount ?? 0,
    },
    activityLast52Weeks: {
      totalContributions: collection.contributionCalendar?.totalContributions ?? 0,
      activeDays,
      longestStreakDays,
      commits: collection.totalCommitContributions ?? 0,
      pullRequests: collection.totalPullRequestContributions ?? 0,
      pullRequestReviews: collection.totalPullRequestReviewContributions ?? 0,
      issues: collection.totalIssueContributions ?? 0,
    },
    pullRequestsToOtherReposLastYear: externalPullRequests,
    repos: repoDetails
      .filter((repo) => repo && !repo.isPrivate)
      .map((repo) => summarizeRepo(repo, login, limits)),
    notes: [
      "Only public repositories are included.",
      `At most ${limits.maxRepos} repositories were analyzed: pinned first, then by stars and recent activity.`,
      "Top-level files only; nested test folders may exist without being detected.",
    ],
  };
}

async function fetchDeveloperEvidence(login, token, options = {}) {
  const limits = { ...DEFAULT_LIMITS, ...options };
  const overview = await runGraphQL(token, OVERVIEW_QUERY, { login });
  const user = overview?.user;
  if (!user) {
    throw new Error(`GitHub user "${login}" not found.`);
  }

  const repoNames = selectRepos(user, limits.maxRepos);
  let repoDetails = [];
  if (repoNames.length > 0) {
    const variables = {};
    repoNames.forEach((full, i) => {
      const [owner, name] = full.split("/");
      variables[`o${i}`] = owner;
      variables[`n${i}`] = name;
    });
    const details = await runGraphQL(token, buildRepoDetailsQuery(repoNames.length), variables);
    repoDetails = repoNames.map((_, i) => details?.[`r${i}`]).filter(Boolean);
  }

  return buildEvidencePack(user, repoDetails, limits);
}

module.exports = {
  DEFAULT_LIMITS,
  buildEvidencePack,
  buildRepoDetailsQuery,
  cleanReadme,
  detectRepoSignals,
  fetchDeveloperEvidence,
  selectRepos,
  summarizeRepo,
};

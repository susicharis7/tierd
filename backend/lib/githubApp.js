/*
 * Client for the Tierd GitHub App: read-only access to the private repos a
 * user picks. No tokens are stored: user and installation tokens are used
 * once and revoked.
 */

const crypto = require("crypto");

const API = "https://api.github.com";
const REQUEST_TIMEOUT_MS = 20_000;
const STATE_TTL_MS = 60 * 60 * 1000; // org members may take a while on GitHub's screen
const MAX_PAGES = 5;

class GitHubAppError extends Error {
  constructor(code, status, message) {
    super(message);
    this.name = "GitHubAppError";
    this.code = code;
    this.status = status;
  }
}

function env(name) {
  return (process.env[name] ?? "").trim();
}

// Accepts the .pem content base64-encoded, or inline with \n escapes.
function readPrivateKey() {
  const raw = env("GITHUB_APP_PRIVATE_KEY");
  if (!raw) return "";
  if (raw.includes("BEGIN")) return raw.replace(/\\n/g, "\n");
  return Buffer.from(raw, "base64").toString("utf8");
}

function getConfig() {
  const config = {
    appId: env("GITHUB_APP_ID"),
    slug: env("GITHUB_APP_SLUG"),
    clientId: env("GITHUB_APP_CLIENT_ID"),
    clientSecret: env("GITHUB_APP_CLIENT_SECRET"),
    privateKey: readPrivateKey(),
  };
  return Object.values(config).every(Boolean) ? config : null;
}

function requireConfig() {
  const config = getConfig();
  if (!config) {
    throw new GitHubAppError("not_configured", 503, "Private repos are not available yet.");
  }
  return config;
}

// ---------------------------------------------------------------- state

function signState(payload, secret) {
  return crypto.createHmac("sha256", secret).update(`tierd-state:${payload}`).digest("base64url");
}

/** Ties the round trip through GitHub to the Tierd user who started it. */
function createState(profileId, now = Date.now()) {
  const { clientSecret } = requireConfig();
  const payload = Buffer.from(
    JSON.stringify({ p: profileId, e: now + STATE_TTL_MS }),
  ).toString("base64url");
  return `${payload}.${signState(payload, clientSecret)}`;
}

function verifyState(state, profileId, now = Date.now()) {
  const { clientSecret } = requireConfig();
  const [payload, signature, extra] = String(state ?? "").split(".");
  if (!payload || !signature || extra !== undefined) return false;
  const expected = Buffer.from(signState(payload, clientSecret));
  const actual = Buffer.from(signature);
  if (expected.length !== actual.length || !crypto.timingSafeEqual(expected, actual)) return false;
  try {
    const { p, e } = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
    return p === profileId && Number(e) > now;
  } catch {
    return false;
  }
}

function buildConnectUrls(profileId) {
  const { slug, clientId } = requireConfig();
  const state = encodeURIComponent(createState(profileId));
  return {
    // First time, or to change which repos the app can see.
    installUrl: `https://github.com/apps/${encodeURIComponent(slug)}/installations/new?state=${state}`,
    // App already installed: only confirms who the user is.
    authorizeUrl: `https://github.com/login/oauth/authorize?client_id=${encodeURIComponent(clientId)}&state=${state}`,
  };
}

// ---------------------------------------------------------------- requests

async function request(path, { method = "GET", authorization, body, base = API } = {}) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      Accept: base === API ? "application/vnd.github+json" : "application/json",
      "User-Agent": "tierd-app",
      ...(authorization ? { Authorization: authorization } : {}),
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    // Only the status and GitHub's message: never the request, which holds tokens.
    throw new GitHubAppError(
      response.status === 404 || response.status === 403 ? "no_access" : "github_failed",
      502,
      `GitHub returned ${response.status}: ${payload?.message ?? "unknown error"}`,
    );
  }
  return payload;
}

async function exchangeCode(code) {
  const { clientId, clientSecret } = requireConfig();
  const payload = await request("/login/oauth/access_token", {
    base: "https://github.com",
    method: "POST",
    body: { client_id: clientId, client_secret: clientSecret, code },
  });
  // GitHub answers 200 with an "error" field for used or expired codes.
  if (!payload?.access_token) {
    throw new GitHubAppError("code_rejected", 400, "The GitHub sign-in expired. Please connect again.");
  }
  return payload.access_token;
}

async function revokeUserToken(token) {
  const { clientId, clientSecret } = requireConfig();
  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString("base64");
  await request(`/applications/${clientId}/token`, {
    method: "DELETE",
    authorization: `Basic ${basic}`,
    body: { access_token: token },
  });
}

async function fetchUser(userToken) {
  return request("/user", { authorization: `Bearer ${userToken}` });
}

async function fetchPages(path, key, authorization) {
  const items = [];
  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const payload = await request(`${path}?per_page=100&page=${page}`, { authorization });
    const batch = payload?.[key] ?? [];
    items.push(...batch);
    if (batch.length < 100) break;
  }
  return items;
}

/**
 * Private repos that BOTH the app and this user can read. Asked with the
 * user's own token on purpose: an installation token would list every repo an
 * organization shared, including ones this person has no access to.
 */
async function listAccessiblePrivateRepos(userToken) {
  const authorization = `Bearer ${userToken}`;
  const installations = await fetchPages("/user/installations", "installations", authorization);
  const repos = [];
  for (const installation of installations) {
    if (installation.suspended_at) continue;
    const found = await fetchPages(
      `/user/installations/${installation.id}/repositories`,
      "repositories",
      authorization,
    );
    for (const repo of found) {
      if (!repo.private) continue;
      repos.push({
        repoId: repo.id,
        installationId: installation.id,
        fullName: repo.full_name,
        pushedAt: repo.pushed_at ?? null,
      });
    }
  }
  return { installationCount: installations.length, repos };
}

function createAppJwt(now = Date.now()) {
  const { appId, privateKey } = requireConfig();
  const seconds = Math.floor(now / 1000);
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const unsigned = `${encode({ alg: "RS256", typ: "JWT" })}.${encode({
    iat: seconds - 60, // tolerate clock drift
    exp: seconds + 540,
    iss: appId,
  })}`;
  const signature = crypto.sign("RSA-SHA256", Buffer.from(unsigned), privateKey).toString("base64url");
  return `${unsigned}.${signature}`;
}

/** Runs `fn` with a token that can only read the given repos, then revokes it. */
async function withInstallationToken(installationId, repoIds, fn) {
  const { token } = await request(`/app/installations/${installationId}/access_tokens`, {
    method: "POST",
    authorization: `Bearer ${createAppJwt()}`,
    body: { repository_ids: repoIds, permissions: { contents: "read", metadata: "read" } },
  });
  try {
    return await fn(token);
  } finally {
    await request("/installation/token", {
      method: "DELETE",
      authorization: `Bearer ${token}`,
    }).catch((err) => console.warn("[githubApp] token revoke failed", err.message));
  }
}

const appAuthorization = () => `Bearer ${createAppJwt()}`;

/** Every account the app is installed on. */
async function listInstallations() {
  const installations = [];
  for (let page = 1; ; page += 1) {
    const batch = await request(`/app/installations?per_page=100&page=${page}`, {
      authorization: appAuthorization(),
    });
    installations.push(...(batch ?? []));
    if ((batch ?? []).length < 100) return installations;
  }
}

async function fetchInstallation(installationId) {
  return request(`/app/installations/${installationId}`, { authorization: appAuthorization() });
}

/** Uninstalls the app from the account, which ends all access to its repos. */
async function deleteInstallation(installationId) {
  await request(`/app/installations/${installationId}`, {
    method: "DELETE",
    authorization: appAuthorization(),
  });
}

module.exports = {
  GitHubAppError,
  buildConnectUrls,
  createAppJwt,
  createState,
  deleteInstallation,
  exchangeCode,
  fetchInstallation,
  fetchUser,
  getConfig,
  listAccessiblePrivateRepos,
  listInstallations,
  revokeUserToken,
  verifyState,
  withInstallationToken,
};

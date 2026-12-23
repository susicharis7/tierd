const crypto = require("crypto");
const express = require("express");
const request = require("supertest");

const { privateKey, publicKey } = crypto.generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const APP_ENV = {
  GITHUB_APP_ID: "123",
  GITHUB_APP_SLUG: "tierd-test",
  GITHUB_APP_CLIENT_ID: "client",
  GITHUB_APP_CLIENT_SECRET: "client-secret",
  GITHUB_APP_PRIVATE_KEY: Buffer.from(privateKey).toString("base64"),
};

const mockGetUser = jest.fn();
const mockRpc = jest.fn();
let mockDb;

// Minimal in-memory stand-in for the Supabase query builder.
function mockFrom(table) {
  const filters = [];
  let op = { type: "select" };
  let single = false;
  const matches = (row) => filters.every((f) => f(row));
  const run = () => {
    const rows = mockDb[table];
    if (op.type === "delete") {
      mockDb[table] = rows.filter((r) => !matches(r));
      return { data: null, error: null };
    }
    if (op.type === "upsert") {
      const keys = op.onConflict.split(",");
      for (const row of [].concat(op.rows)) {
        mockDb[table] = mockDb[table].filter((r) => !keys.every((k) => r[k] === row[k]));
        mockDb[table].push(row);
      }
      return { data: single ? op.rows : null, error: null };
    }
    const found = rows.filter(matches);
    if (op.type === "update") {
      found.forEach((r) => Object.assign(r, op.patch));
      return { data: null, error: null };
    }
    return { data: single ? found[0] ?? null : found, error: null };
  };
  const q = {
    select: () => q,
    order: () => q,
    delete: () => ((op = { type: "delete" }), q),
    update: (patch) => ((op = { type: "update", patch }), q),
    upsert: (rows, { onConflict }) => ((op = { type: "upsert", rows, onConflict }), q),
    eq: (k, v) => (filters.push((r) => r[k] === v), q),
    in: (k, v) => (filters.push((r) => v.includes(r[k])), q),
    gt: (k, v) => (filters.push((r) => r[k] > v), q),
    lt: (k, v) => (filters.push((r) => r[k] < v), q),
    single: () => ((single = true), q),
    maybeSingle: () => ((single = true), q),
    then: (resolve, reject) => Promise.resolve().then(run).then(resolve, reject),
  };
  return q;
}

jest.mock("../lib/supabase", () => ({
  supabaseAdmin: {
    auth: { getUser: (...args) => mockGetUser(...args) },
    from: (table) => mockFrom(table),
    rpc: (...args) => mockRpc(...args),
  },
}));

const { createAppJwt, createState, verifyState } = require("../lib/githubApp");
const { removeAbandonedAccess } = require("../services/privateWorkService");
const { createRedactor, summarizePrivateRepo } = require("../services/developerAnalysis/privateEvidence");

const app = express();
app.use(express.json());
app.use("/api/github-app", require("../routes/githubApp"));

const USER = { id: "user-1", identities: [{ provider: "github", id: "42" }] };
const call = (method, path) =>
  request(app)[method](`/api/github-app${path}`).set("Authorization", "Bearer t");

const REPO = {
  databaseId: 7,
  description: "Acme-Corp billing",
  homepageUrl: "https://billing.acme-corp.com",
  stargazerCount: 0,
  forkCount: 0,
  isArchived: false,
  createdAt: "2025-01-01",
  pushedAt: "2026-12-01",
  primaryLanguage: { name: "Go" },
  languages: { totalSize: 10, edges: [{ size: 10, node: { name: "Go" } }] },
  repositoryTopics: { nodes: [{ topic: { name: "acme-corp" } }] },
  readmeUpper: { text: "# secret-billing\nAsk jane@acme-corp.com. API_KEY=abcdef123456" },
  rootTree: { entries: [{ name: "tests", type: "tree" }, { name: "secret-billing.sln", type: "blob" }] },
  workflows: { entries: [{ name: "ci.yml" }] },
  defaultBranchRef: {
    target: {
      everyone: { totalCount: 500 },
      history: {
        totalCount: 80,
        nodes: [
          { messageHeadline: "fix secret-billing retry", committedDate: "2026-12-01T00:00:00Z", additions: 5, deletions: 1, author: { user: { login: "dev" } } },
        ],
      },
    },
  },
};

let calls;
let github;
beforeEach(() => {
  Object.assign(process.env, APP_ENV);
  mockDb = { github_app_repo_options: [], private_work_evidence: [] };
  mockGetUser.mockReset().mockResolvedValue({ data: { user: USER }, error: null });
  mockRpc.mockReset().mockResolvedValue({ data: true, error: null });
  jest.spyOn(console, "error").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  calls = [];
  github = {
    userId: 42,
    repos: [
      { id: 7, private: true, full_name: "acme-corp/secret-billing", pushed_at: "2026-12-01" },
      { id: 8, private: false, full_name: "dev/public", pushed_at: "2026-12-01" },
    ],
    graphql: { data: { repository: REPO } },
    account: { type: "User", id: 42 },
    installations: [],
  };
  jest.spyOn(global, "fetch").mockImplementation(async (url, init = {}) => {
    const path = url.replace(/^https:\/\/(api\.)?github\.com/, "").replace(/\?.*/, "");
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ method: init.method ?? "GET", path, body, auth: init.headers.Authorization });
    const reply = (status, json) => ({ ok: status < 400, status, json: async () => json, text: async () => "" });
    if (path === "/login/oauth/access_token") return reply(200, { access_token: "user-token" });
    if (path === "/user") return reply(200, { id: github.userId, login: "dev", node_id: "N1" });
    if (path === "/user/installations") return reply(200, { installations: [{ id: 99 }] });
    if (path === "/user/installations/99/repositories") return reply(200, { repositories: github.repos });
    if (path.endsWith("/access_tokens")) return reply(201, { token: "inst-token" });
    if (path === "/graphql") {
      if (github.failures > 0) {
        github.failures -= 1;
        return reply(502, null);
      }
      return reply(200, github.graphql);
    }
    if (path === "/app/installations") return reply(200, github.installations);
    if (path === "/app/installations/99" && init.method !== "DELETE") return reply(200, { id: 99, account: github.account });
    if (path === "/app/installations/99" && github.uninstallFails) return reply(500, null);
    if (init.method === "DELETE") return reply(204, null);
    return reply(404, { message: "Not Found" });
  });
});
afterEach(() => jest.restoreAllMocks());

const connect = () => call("post", "/callback").send({ code: "c", state: createState("user-1") });

describe("state and app token", () => {
  test("state works only for the user who started, untampered and unexpired", () => {
    const state = createState("user-1");
    expect(verifyState(state, "user-1")).toBe(true);
    expect(verifyState(state, "user-2")).toBe(false);
    expect(verifyState(`${state}x`, "user-1")).toBe(false);
    expect(verifyState(state, "user-1", Date.now() + 2 * 60 * 60 * 1000)).toBe(false);
    expect(verifyState(undefined, "user-1")).toBe(false);
  });

  test("app JWT is signed with the private key and short-lived", () => {
    const [head, body, signature] = createAppJwt().split(".");
    expect(
      crypto.verify("RSA-SHA256", Buffer.from(`${head}.${body}`), publicKey, Buffer.from(signature, "base64url")),
    ).toBe(true);
    const claims = JSON.parse(Buffer.from(body, "base64url"));
    expect(claims.iss).toBe("123");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });
});

describe("connect", () => {
  test("status says unavailable until the app is configured", async () => {
    delete process.env.GITHUB_APP_ID;
    expect((await call("get", "/status")).body).toEqual({ available: false });
  });

  test("requires sign-in and a linked GitHub account", async () => {
    expect((await request(app).post("/api/github-app/connect")).status).toBe(401);
    mockGetUser.mockResolvedValue({ data: { user: { id: "user-1", identities: [] } }, error: null });
    expect((await call("post", "/connect")).body.error).toBe("github_not_linked");
  });

  test("lists private repos only and revokes the user token", async () => {
    expect((await connect()).body).toEqual({ installed: true, repoCount: 1 });
    const { body } = await call("get", "/status");
    expect(body.repos.map((r) => r.fullName)).toEqual(["acme-corp/secret-billing"]);
    expect(calls).toContainEqual(
      expect.objectContaining({ method: "DELETE", path: "/applications/client/token", body: { access_token: "user-token" } }),
    );
  });

  test("rejects another user's state before contacting GitHub", async () => {
    const res = await call("post", "/callback").send({ code: "c", state: createState("user-2") });
    expect(res.body.error).toBe("invalid_state");
    expect(calls).toHaveLength(0);
  });

  test("rejects a GitHub account that isn't the linked one, still revoking the token", async () => {
    github.userId = 666;
    expect((await connect()).body.error).toBe("account_mismatch");
    expect(mockDb.github_app_repo_options).toHaveLength(0);
    expect(calls.some((c) => c.path === "/applications/client/token")).toBe(true);
    expect(calls.some((c) => c.path === "/user/installations")).toBe(false);
  });
});

describe("preview and approve", () => {
  test("refuses repos GitHub did not confirm for this user", async () => {
    await connect();
    const res = await call("post", "/preview").send({ repoIds: [7, 1234] });
    expect(res.status).toBe(409);
    expect(calls.some((c) => c.path.endsWith("/access_tokens"))).toBe(false);
  });

  test.each([[[]], [[1, 2, 3, 4, 5, 6]], [["7"]], ["7"], [undefined]])(
    "rejects invalid selection %j",
    async (repoIds) => {
      expect((await call("post", "/preview").send({ repoIds })).status).toBe(400);
    },
  );

  test("uses a read-only token for just the picked repos and revokes it", async () => {
    await connect();
    const res = await call("post", "/preview").send({ repoIds: [7] });
    expect(res.status).toBe(200);
    expect(calls.find((c) => c.path === "/app/installations/99/access_tokens").body).toEqual({
      repository_ids: [7],
      permissions: { contents: "read", metadata: "read" },
    });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", path: "/installation/token", auth: "Bearer inst-token" });
  });

  test("stores exactly what was shown, without names, emails or secrets", async () => {
    await connect();
    const { body } = await call("post", "/preview").send({ repoIds: [7] });
    const [draft] = mockDb.private_work_evidence;
    expect(draft.status).toBe("draft");
    expect(draft.id).toBe(body.draftId);
    expect(draft.evidence).toEqual(body.evidence);
    const text = JSON.stringify(body.evidence);
    expect(text).not.toMatch(/acme|secret-billing|jane|abcdef123456/i);
    expect(body.evidence.repos[0]).toMatchObject({
      repo: "private-1",
      ownedByDeveloper: false,
      signals: { hasTests: true, hasCi: true },
      commits: { byDeveloperTotal: 80, byEveryoneTotal: 500 },
    });
  });

  test("a new preview gets a new id, so an old one can't be approved", async () => {
    await connect();
    const first = await call("post", "/preview").send({ repoIds: [7] });
    const second = await call("post", "/preview").send({ repoIds: [7] });
    expect(second.body.draftId).not.toBe(first.body.draftId);
    expect(mockDb.private_work_evidence).toHaveLength(1);
  });

  test("fails if the name now points at a different repo, without leaking the name", async () => {
    await connect();
    github.graphql = { data: { repository: { ...REPO, databaseId: 8 } } };
    const res = await call("post", "/preview").send({ repoIds: [7] });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toMatch(/acme/i);
    expect(calls.at(-1).path).toBe("/installation/token");
  });

  test.each([
    [2, 200],
    [3, 500],
  ])("after %i temporary GitHub errors the preview returns %i", async (failures, status) => {
    await connect();
    github.failures = failures;
    expect((await call("post", "/preview").send({ repoIds: [7] })).status).toBe(status);
    expect(calls.filter((c) => c.path === "/graphql")).toHaveLength(3);
  });

  test("approve is tied to the caller, and reports an expired draft", async () => {
    const draftId = crypto.randomUUID();
    expect((await call("post", "/approve").send({ draftId })).body).toEqual({ ok: true, accessRemoved: true });
    expect(mockRpc.mock.calls[0][1]).toMatchObject({ p_profile_id: "user-1", p_draft_id: draftId });
    mockRpc.mockResolvedValue({ data: false, error: null });
    expect((await call("post", "/approve").send({ draftId })).status).toBe(409);
    expect((await call("post", "/approve").send({ draftId: "x" })).status).toBe(400);
  });

  test("delete removes this user's data only", async () => {
    await connect();
    mockDb.private_work_evidence.push({ profile_id: "user-2" }, { profile_id: "user-1" });
    await call("delete", "/");
    expect(mockDb.github_app_repo_options).toHaveLength(0);
    expect(mockDb.private_work_evidence).toEqual([{ profile_id: "user-2" }]);
  });
});

describe("removing access", () => {
  const uninstalled = () =>
    calls.filter((c) => c.method === "DELETE" && c.path.startsWith("/app/installations/")).map((c) => c.path);
  const approve = () => call("post", "/approve").send({ draftId: crypto.randomUUID() });

  test("approving uninstalls the app from the user's own account", async () => {
    await connect();
    expect((await approve()).body).toEqual({ ok: true, accessRemoved: true });
    expect(uninstalled()).toEqual(["/app/installations/99"]);
  });

  test.each([
    ["an organization", { type: "Organization", id: 5 }],
    ["someone else's account", { type: "User", id: 43 }],
  ])("approving leaves %s alone and says so", async (_name, account) => {
    github.account = account;
    await connect();
    expect((await approve()).body).toEqual({ ok: true, accessRemoved: false });
    expect(uninstalled()).toEqual([]);
  });

  test("a failed uninstall keeps the approval but reports remaining access", async () => {
    github.uninstallFails = true;
    await connect();
    const res = await approve();
    expect(res.status).toBe(200);
    expect(res.body.accessRemoved).toBe(false);
  });

  test("an expired draft does not uninstall anything", async () => {
    await connect();
    mockRpc.mockResolvedValue({ data: false, error: null });
    expect((await approve()).status).toBe(409);
    expect(uninstalled()).toEqual([]);
  });

  test("deleting the data also uninstalls", async () => {
    await connect();
    expect((await call("delete", "/")).body).toEqual({ ok: true, accessRemoved: true });
    expect(uninstalled()).toEqual(["/app/installations/99"]);
  });

  test("the preview keeps the repo list alive as long as the draft", async () => {
    await connect();
    mockDb.github_app_repo_options[0].expires_at = new Date(Date.now() + 1000).toISOString();
    await call("post", "/preview").send({ repoIds: [7] });
    expect(mockDb.github_app_repo_options[0].expires_at).toBe(mockDb.private_work_evidence[0].expires_at);
  });

  test("cleanup removes only old, unused, personal installs", async () => {
    const at = (minutes) => new Date(Date.now() + minutes * 60_000).toISOString();
    const install = (id, type, created, updated = created) => ({
      id, account: { type, id }, created_at: at(created), updated_at: at(updated),
    });
    github.installations = [
      install(1, "User", -120),
      install(2, "User", -10),
      install(3, "User", -120, -10),
      install(4, "Organization", -120),
      install(5, "User", -120),
      install(6, "User", -120),
    ];
    mockDb.github_app_repo_options = [
      { profile_id: "a", installation_id: 5, expires_at: at(10) },
      { profile_id: "b", installation_id: 6, expires_at: at(-10) },
    ];
    await removeAbandonedAccess();
    expect(uninstalled()).toEqual(["/app/installations/1", "/app/installations/6"]);
  });

  test("cleanup does nothing when the app is not configured", async () => {
    delete process.env.GITHUB_APP_ID;
    await removeAbandonedAccess();
    expect(calls).toHaveLength(0);
  });
});

describe("redaction", () => {
  const redact = createRedactor(["acme/ui"]);

  test.each([
    ["token ghp_abcdefghijklmnopqrstuvwxyz0123456789", "ghp_"],
    ["postgres://admin:hunter2@db/prod", "hunter2"],
    ["password: hunter2hunter2", "hunter2"],
    ["key AKIAABCDEFGHIJKLMNOP", "AKIA"],
    ["-----BEGIN RSA PRIVATE KEY-----\nMIIabc\n-----END RSA PRIVATE KEY-----", "MIIabc"],
  ])("removes %j", (text, secret) => {
    expect(redact(text)).not.toContain(secret);
  });

  test("keeps ordinary text, including words that match very short repo names", () => {
    expect(redact("Improve the ui and token handling")).toBe("Improve the ui and token handling");
    expect(redact("see acme/ui")).toBe("see [name]");
  });

  test.each([
    ["dev/safest-airport-game", 'New Tizzy\'s "Safest Airport" Game', "New Tizzy's \"[name]"],
    ["dev/safest-airport-game", "run safestAirportGame now", "run [name] now"],
    ["dev/MobileProgProject", "Mobile Prog Project setup", "[name] setup"],
    ["dev/checkedoutRBLX", "checkedout_rblx.lua", "[name].lua"],
    ["dev/safest-airport-game", "The safest game at the airport", "The safest game at the airport"],
  ])("%s: %j", (fullName, text, expected) => {
    expect(createRedactor([fullName])(text)).toBe(expected);
  });

  test("secrets are removed before the README is cut to size", () => {
    const secret = `ghp_${"a".repeat(36)}`;
    const summary = summarizePrivateRepo(
      { ...REPO, readmeUpper: { text: `${"x".repeat(1490)} ${secret}` } },
      { alias: "private-1", login: "dev", fullName: "acme/ui", redact },
    );
    expect(summary.readme).not.toContain("ghp_");
  });
});

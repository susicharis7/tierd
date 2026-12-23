/*
 * Private repos in the AI analysis: connect → pick repos → preview → approve.
 * See docs/GITHUB_APP.md.
 */

const crypto = require("crypto");

const { supabaseAdmin } = require("../lib/supabase");
const {
  GitHubAppError,
  buildConnectUrls,
  exchangeCode,
  fetchUser,
  getConfig,
  listAccessiblePrivateRepos,
  revokeUserToken,
  verifyState,
  withInstallationToken,
} = require("../lib/githubApp");
const { fetchPrivateEvidence } = require("./developerAnalysis/privateEvidence");

const OPTIONS = "github_app_repo_options";
const EVIDENCE = "private_work_evidence";
const MAX_REPOS = 5;
const DRAFT_TTL_MS = 60 * 60 * 1000;
const APPROVED_TTL_MS = 30 * 24 * 60 * 60 * 1000;

function inFuture(ms) {
  return new Date(Date.now() + ms).toISOString();
}

function check({ data, error }, what) {
  if (error) throw new Error(`${what} failed: ${error.message}`);
  return data;
}

// Taken from Supabase Auth, not profile_external_accounts: users can edit that.
function linkedGithubId(user) {
  const identity = (user.identities ?? []).find((i) => i.provider === "github");
  const id = identity?.identity_data?.provider_id ?? identity?.identity_data?.sub ?? identity?.id;
  return id ? String(id) : null;
}

async function deleteExpired() {
  const now = new Date().toISOString();
  for (const table of [OPTIONS, EVIDENCE]) {
    const { error } = await supabaseAdmin.from(table).delete().lt("expires_at", now);
    if (error) console.warn(`[privateWork] cleanup of ${table} failed`, error.message);
  }
}

async function getStatus(user) {
  if (!getConfig()) return { available: false };

  const now = new Date().toISOString();
  const [options, approved] = await Promise.all([
    supabaseAdmin
      .from(OPTIONS)
      .select("repo_id, full_name, pushed_at")
      .eq("profile_id", user.id)
      .gt("expires_at", now)
      .order("pushed_at", { ascending: false, nullsFirst: false }),
    supabaseAdmin
      .from(EVIDENCE)
      .select("repo_names, evidence, approved_at, expires_at")
      .eq("profile_id", user.id)
      .eq("status", "approved")
      .gt("expires_at", now)
      .maybeSingle(),
  ]);
  const optionRows = check(options, "repo options read") ?? [];
  const approvedRow = check(approved, "approved evidence read");

  return {
    available: true,
    githubLinked: Boolean(linkedGithubId(user)),
    maxRepos: MAX_REPOS,
    repos: optionRows.map((r) => ({
      id: Number(r.repo_id),
      fullName: r.full_name,
      pushedAt: r.pushed_at,
    })),
    approved: approvedRow
      ? {
          repoNames: approvedRow.repo_names,
          evidence: approvedRow.evidence,
          approvedAt: approvedRow.approved_at,
          expiresAt: approvedRow.expires_at,
        }
      : null,
  };
}

function startConnect(user) {
  if (!linkedGithubId(user)) {
    throw new GitHubAppError("github_not_linked", 400, "Link your GitHub account first.");
  }
  return buildConnectUrls(user.id);
}

async function completeConnect(user, { code, state }) {
  if (typeof code !== "string" || !code || !verifyState(state, user.id)) {
    throw new GitHubAppError("invalid_state", 400, "This GitHub link expired. Please connect again.");
  }

  const token = await exchangeCode(code);
  let githubUser;
  let access;
  try {
    githubUser = await fetchUser(token);
    if (String(githubUser.id) !== linkedGithubId(user)) {
      throw new GitHubAppError(
        "account_mismatch",
        403,
        "That GitHub account isn't the one linked to your Tierd profile.",
      );
    }
    access = await listAccessiblePrivateRepos(token);
  } finally {
    await revokeUserToken(token).catch((err) =>
      console.warn("[privateWork] user token revoke failed", err.message),
    );
  }

  await deleteExpired();
  check(
    await supabaseAdmin.from(OPTIONS).delete().eq("profile_id", user.id),
    "repo options reset",
  );
  if (access.repos.length > 0) {
    const expiresAt = inFuture(DRAFT_TTL_MS);
    check(
      await supabaseAdmin.from(OPTIONS).upsert(
        access.repos.map((r) => ({
          profile_id: user.id,
          repo_id: r.repoId,
          installation_id: r.installationId,
          full_name: r.fullName,
          pushed_at: r.pushedAt,
          github_login: githubUser.login,
          github_node_id: githubUser.node_id,
          expires_at: expiresAt,
        })),
        { onConflict: "profile_id,repo_id" },
      ),
      "repo options write",
    );
  }
  return { installed: access.installationCount > 0, repoCount: access.repos.length };
}

async function createPreview(user, repoIds) {
  const ids = Array.isArray(repoIds) ? [...new Set(repoIds)] : [];
  if (ids.length < 1 || ids.length > MAX_REPOS || !ids.every(Number.isSafeInteger)) {
    throw new GitHubAppError("invalid_selection", 400, `Pick between 1 and ${MAX_REPOS} repos.`);
  }

  // Only repos GitHub confirmed for this user, so an id can't be guessed.
  const rows = check(
    await supabaseAdmin
      .from(OPTIONS)
      .select("repo_id, installation_id, full_name, github_login, github_node_id")
      .eq("profile_id", user.id)
      .gt("expires_at", new Date().toISOString())
      .in("repo_id", ids),
    "repo options read",
  );
  if ((rows ?? []).length !== ids.length) {
    throw new GitHubAppError("selection_expired", 409, "Your repo list expired. Please connect again.");
  }

  const evidence = await collectEvidence(rows);
  const draft = check(
    await supabaseAdmin
      .from(EVIDENCE)
      .upsert(
        {
          // A new id every time: approving an older preview must not
          // approve content the user hasn't seen.
          id: crypto.randomUUID(),
          profile_id: user.id,
          status: "draft",
          evidence,
          repo_names: rows.map((r) => r.full_name),
          created_at: new Date().toISOString(),
          expires_at: inFuture(DRAFT_TTL_MS),
        },
        { onConflict: "profile_id,status" },
      )
      .select("id")
      .single(),
    "draft write",
  );
  return { draftId: draft.id, repoNames: rows.map((r) => r.full_name), evidence };
}

// Opens one repo-limited token per installation, then reads all repos together
// so aliases and name removal cover the whole selection.
async function collectEvidence(rows) {
  const byInstallation = new Map();
  for (const row of rows) {
    const list = byInstallation.get(row.installation_id) ?? [];
    byInstallation.set(row.installation_id, [...list, Number(row.repo_id)]);
  }
  const tokens = new Map();
  const installations = [...byInstallation];

  const openNext = (index) => {
    if (index === installations.length) {
      return fetchPrivateEvidence(
        rows.map((r) => ({
          repoId: Number(r.repo_id),
          fullName: r.full_name,
          token: tokens.get(r.installation_id),
        })),
        { login: rows[0].github_login, nodeId: rows[0].github_node_id },
      );
    }
    const [installationId, repoIds] = installations[index];
    return withInstallationToken(installationId, repoIds, (token) => {
      tokens.set(installationId, token);
      return openNext(index + 1);
    });
  };
  return openNext(0);
}

async function approvePreview(user, draftId) {
  if (!/^[0-9a-f-]{36}$/i.test(String(draftId ?? ""))) {
    throw new GitHubAppError("invalid_draft", 400, "Nothing to approve.");
  }
  const ok = check(
    await supabaseAdmin.rpc("approve_private_work_evidence", {
      p_profile_id: user.id,
      p_draft_id: draftId,
      p_expires_at: inFuture(APPROVED_TTL_MS),
    }),
    "approve",
  );
  if (!ok) {
    throw new GitHubAppError("draft_expired", 409, "This preview expired. Please create a new one.");
  }
}

async function removeAll(user) {
  for (const table of [OPTIONS, EVIDENCE]) {
    check(
      await supabaseAdmin.from(table).delete().eq("profile_id", user.id),
      `${table} delete`,
    );
  }
}

module.exports = {
  approvePreview,
  completeConnect,
  createPreview,
  getStatus,
  removeAll,
  startConnect,
};

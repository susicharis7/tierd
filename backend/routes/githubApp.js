const express = require("express");
const { supabaseAdmin } = require("../lib/supabase");
const { GitHubAppError } = require("../lib/githubApp");
const {
  approvePreview,
  completeConnect,
  createPreview,
  getStatus,
  removeAll,
  startConnect,
} = require("../services/privateWorkService");

const router = express.Router();

async function resolveCaller(req) {
  const header = req.headers.authorization ?? "";
  const match = header.match(/^Bearer\s+(.+)$/i);
  if (!match) return null;

  const { data, error } = await supabaseAdmin.auth.getUser(match[1]);
  if (error || !data?.user) return null;
  return data.user;
}

function handle(action) {
  return async (req, res) => {
    try {
      const user = await resolveCaller(req);
      if (!user) {
        return res.status(401).json({ error: "not_signed_in", message: "Not signed in." });
      }
      return res.status(200).json(await action(user, req.body ?? {}));
    } catch (err) {
      if (err instanceof GitHubAppError && err.status < 500) {
        return res.status(err.status).json({ error: err.code, message: err.message });
      }
      // Details can include private repo names, so they stay in our logs.
      console.error(`[${req.method} ${req.baseUrl}${req.path}] failed`, err?.message ?? err);
      return res.status(err instanceof GitHubAppError ? err.status : 500).json({
        error: err instanceof GitHubAppError ? err.code : "private_work_failed",
        message: "Something went wrong with your private repos. Please try again.",
      });
    }
  };
}

router.get("/status", handle((user) => getStatus(user)));

router.post("/connect", handle(async (user) => startConnect(user)));

router.post(
  "/callback",
  handle((user, body) => completeConnect(user, { code: body.code, state: body.state })),
);

router.post("/preview", handle((user, body) => createPreview(user, body.repoIds)));

router.post(
  "/approve",
  handle(async (user, body) => {
    const { accessRemoved } = await approvePreview(user, body.draftId);
    return { ok: true, accessRemoved };
  }),
);

router.delete(
  "/",
  handle(async (user) => {
    const { accessRemoved } = await removeAll(user);
    return { ok: true, accessRemoved };
  }),
);

module.exports = router;

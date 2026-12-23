const { supabaseAdmin } = require("../lib/supabase");
const { computePlacementBreakdown } = require("./placementScore");
const { buildEvaluationReport } = require("./evaluationReport");
const {
  AnalysisUnavailableError,
  analyzeDeveloper,
  deletePrivateEvidence,
} = require("./developerAnalysis/analyzeDeveloper");

// The AI may nudge the deterministic placement by at most this many points.
const AI_ADJUSTMENT_LIMIT = 60;

// A run that stopped reporting (e.g. the server restarted) no longer blocks a
// new one. Runs set an absolute score, so repeating one can't pay twice.
const STALE_RUN_MS = 10 * 60 * 1000;

class EvaluationError extends Error {
  constructor(code, status, message, extra = {}) {
    super(message);
    this.name = "EvaluationError";
    this.code = code;
    this.status = status;
    this.extra = extra;
  }
}

function clamp(value, min, max) {
  return Math.max(min, Math.min(max, value));
}

function toNumber(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function roundInt(value) {
  return Math.round(toNumber(value, 0));
}

function toIsoNow() {
  return new Date().toISOString();
}

function normalizeRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    status: row.status,
    progressPct: row.progress_pct,
    stageKey: row.stage_key,
    stageLabel: row.stage_label,
    readiness: row.readiness ?? {},
    signals: row.signals ?? {},
    deterministicBreakdown: row.deterministic_breakdown ?? {},
    aiFeedback: row.ai_feedback ?? {},
    aiAdjustment: row.ai_adjustment ?? 0,
    finalDelta: row.final_delta ?? 0,
    scoreBefore: row.score_before ?? null,
    scoreAfter: row.score_after ?? null,
    tierBefore: row.tier_before ?? null,
    tierAfter: row.tier_after ?? null,
    errorMessage: row.error_message ?? null,
    startedAt: row.started_at ?? null,
    completedAt: row.completed_at ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
    report: buildEvaluationReport(row),
  };
}

async function getReadiness(profileId) {
  const { data, error } = await supabaseAdmin.rpc(
    "get_profile_evaluation_readiness",
    { p_profile_id: profileId },
  );
  if (error) {
    throw new EvaluationError(
      "readiness_failed",
      500,
      `Failed to compute readiness: ${error.message}`,
    );
  }
  return data ?? {
    canEvaluate: false,
    completedCount: 0,
    totalRequired: 4,
    steps: [],
  };
}

async function getSignalSnapshot(profileId) {
  const { data, error } = await supabaseAdmin.rpc(
    "get_profile_evaluation_signal_snapshot",
    { p_profile_id: profileId },
  );
  if (error) {
    throw new EvaluationError(
      "signals_failed",
      500,
      `Failed to load evaluation signals: ${error.message}`,
    );
  }
  return data ?? {};
}

async function getCurrentScoreTier(profileId) {
  const { data: scoreRow, error: scoreError } = await supabaseAdmin
    .from("profile_scores")
    .select("total_score")
    .eq("profile_id", profileId)
    .maybeSingle();

  if (scoreError) {
    throw new EvaluationError(
      "profile_metrics_failed",
      500,
      `Failed to read profile score: ${scoreError.message}`,
    );
  }

  const rawTotal = toNumber(scoreRow?.total_score, 0);

  const { data: tierRows, error: tierError } = await supabaseAdmin
    .from("tiers")
    .select("code, name, min_score")
    .lte("min_score", rawTotal)
    .order("min_score", { ascending: false })
    .limit(1);

  if (tierError) {
    throw new EvaluationError(
      "profile_tier_failed",
      500,
      `Failed to resolve profile tier: ${tierError.message}`,
    );
  }

  const tierRow = Array.isArray(tierRows) ? tierRows[0] ?? null : null;

  return {
    totalScore: rawTotal,
    tierCode: tierRow?.code ?? "unranked",
    tierName: tierRow?.name ?? "Unranked",
  };
}

async function getLatestRun(profileId) {
  const { data, error } = await supabaseAdmin
    .from("evaluation_runs")
    .select("*")
    .eq("profile_id", profileId)
    .order("created_at", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) {
    throw new EvaluationError(
      "run_read_failed",
      500,
      `Failed to read latest evaluation run: ${error.message}`,
    );
  }

  return data ?? null;
}

async function createRun(profileId, readiness) {
  const { data, error } = await supabaseAdmin
    .from("evaluation_runs")
    .insert({
      profile_id: profileId,
      status: "queued",
      progress_pct: 0,
      stage_key: "queued",
      stage_label: "Queued",
      readiness: readiness ?? {},
    })
    .select("*")
    .single();

  if (error) {
    if (error.code === "23505") {
      throw new EvaluationError(
        "run_already_active",
        409,
        "An evaluation run is already active for this profile.",
      );
    }
    throw new EvaluationError(
      "run_create_failed",
      500,
      `Failed to create evaluation run: ${error.message}`,
    );
  }

  return data;
}

async function updateRun(runId, patch) {
  const { error } = await supabaseAdmin
    .from("evaluation_runs")
    .update({
      ...patch,
      updated_at: toIsoNow(),
    })
    .eq("id", runId);

  if (error) {
    throw new EvaluationError(
      "run_update_failed",
      500,
      `Failed to update evaluation run: ${error.message}`,
    );
  }
}

async function insertEvaluationScoreEvent(profileId, runId, points, metadata) {
  if (!points) return;

  const { error } = await supabaseAdmin.from("score_events").insert({
    profile_id: profileId,
    points,
    reason_type: "ai_evaluation",
    reason_ref_id: runId,
    metadata: metadata ?? {},
    created_at: toIsoNow(),
  });

  if (error) {
    throw new EvaluationError(
      "score_event_failed",
      500,
      `Failed to write evaluation score event: ${error.message}`,
    );
  }
}

// Highest score a placement may assign: one point below the top tier's
// threshold, so the top tier (T0) is only reachable through the score ledger.
async function getPlacementCeiling() {
  const { data, error } = await supabaseAdmin
    .from("tiers")
    .select("min_score")
    .order("min_score", { ascending: false })
    .limit(1);

  if (error) {
    throw new EvaluationError(
      "profile_tier_failed",
      500,
      `Failed to read tier ladder: ${error.message}`,
    );
  }

  const topMin = toNumber(Array.isArray(data) ? data[0]?.min_score : null, 0);
  return topMin > 0 ? topMin - 1 : Number.POSITIVE_INFINITY;
}

/**
 * Everyone gets one evaluation. Results from before the AI analysis existed
 * don't count towards that, so those builders get one more.
 */
async function getEvaluationHistory(profileId) {
  const { data, error } = await supabaseAdmin
    .from("evaluation_runs")
    .select("analysis_version:ai_feedback->>analysisVersion")
    .eq("profile_id", profileId)
    .eq("status", "completed");
  if (error) {
    throw new EvaluationError(
      "run_read_failed",
      500,
      `Failed to read evaluation history: ${error.message}`,
    );
  }
  const rows = data ?? [];
  const evaluated = rows.some((row) => row.analysis_version);
  return { evaluated, canReevaluate: rows.length > 0 && !evaluated };
}

function isActive(run) {
  return run?.status === "queued" || run?.status === "running";
}

function isStale(run) {
  return isActive(run) && Date.now() - Date.parse(run.updated_at ?? run.created_at) > STALE_RUN_MS;
}

async function processEvaluationRun(runId, profileId) {
  try {
    await updateRun(runId, {
      status: "running",
      progress_pct: 10,
      stage_key: "collect_signals",
      stage_label: "Collecting profile signals",
      started_at: toIsoNow(),
    });

    const readiness = await getReadiness(profileId);
    if (!readiness?.canEvaluate) {
      throw new EvaluationError(
        "requirements_incomplete",
        400,
        "Evaluation requirements are not complete.",
      );
    }

    const snapshot = await getSignalSnapshot(profileId);
    const before = await getCurrentScoreTier(profileId);

    await updateRun(runId, {
      progress_pct: 35,
      stage_key: "deterministic_score",
      stage_label: "Calculating deterministic score",
      readiness,
      signals: snapshot,
      score_before: before.totalScore,
      tier_before: before.tierCode ?? before.tierName,
    });

    const deterministic = computePlacementBreakdown(snapshot);

    await updateRun(runId, {
      progress_pct: 65,
      stage_key: "ai_review",
      stage_label: "AI is reviewing your work (up to a minute)",
      deterministic_breakdown: deterministic,
    });

    const { feedback, adjustment, privateEvidenceId } = await analyzeDeveloper(profileId, {
      adjustmentLimit: AI_ADJUSTMENT_LIMIT,
    });

    const ceiling = await getPlacementCeiling();
    const placementScore = clamp(roundInt(deterministic.totalScore + adjustment), 0, ceiling);
    // A re-evaluation never costs a builder points.
    const { canReevaluate: isReevaluation } = await getEvaluationHistory(profileId);
    const keptPreviousScore = isReevaluation && before.totalScore > placementScore;
    const targetScore = keptPreviousScore ? before.totalScore : placementScore;
    const finalDelta = targetScore - before.totalScore;

    await updateRun(runId, {
      progress_pct: 90,
      stage_key: "apply_score",
      stage_label: "Applying final score",
      ai_feedback: { ...feedback, placementScore, isReevaluation, keptPreviousScore },
      ai_adjustment: adjustment,
      final_delta: finalDelta,
    });

    await insertEvaluationScoreEvent(profileId, runId, finalDelta, {
      target_score: targetScore,
      placement_ceiling: Number.isFinite(ceiling) ? ceiling : null,
      score_before: before.totalScore,
      deterministic,
      ai: { adjustment, analysisVersion: feedback.analysisVersion, model: feedback.model },
    });

    const after = await getCurrentScoreTier(profileId);

    await updateRun(runId, {
      status: "completed",
      progress_pct: 100,
      stage_key: "completed",
      stage_label: "Evaluation completed",
      score_after: after.totalScore,
      tier_after: after.tierCode ?? after.tierName,
      completed_at: toIsoNow(),
      error_message: null,
    });
    await deletePrivateEvidence(privateEvidenceId);
  } catch (err) {
    const message = err instanceof Error ? err.message : "Evaluation failed.";
    try {
      await updateRun(runId, {
        status: "failed",
        progress_pct: 100,
        stage_key: "failed",
        stage_label: "Evaluation failed",
        error_message: message,
        completed_at: toIsoNow(),
      });
    } catch (updateErr) {
      console.error("[evaluation] failed to mark run as failed", updateErr);
    }
    console.error("[evaluation] run failed", {
      runId,
      profileId,
      err: err instanceof AnalysisUnavailableError ? err.cause?.message : err,
    });
  }
}

async function getEvaluationStatus(profileId) {
  const [readiness, latest, history] = await Promise.all([
    getReadiness(profileId),
    getLatestRun(profileId),
    getEvaluationHistory(profileId),
  ]);
  const run = normalizeRun(latest);
  if (isStale(latest)) {
    run.status = "failed";
    run.errorMessage = "The evaluation was interrupted. Please start it again.";
  }

  return {
    readiness,
    latestRun: run,
    alreadyEvaluated: history.evaluated,
    canReevaluate: history.canReevaluate,
  };
}

async function startEvaluation(profileId) {
  const readiness = await getReadiness(profileId);
  if (!readiness?.canEvaluate) {
    throw new EvaluationError(
      "requirements_incomplete",
      400,
      "Complete all required steps before evaluation.",
      { readiness },
    );
  }

  const [latest, history] = await Promise.all([
    getLatestRun(profileId),
    getEvaluationHistory(profileId),
  ]);
  if (history.evaluated) {
    throw new EvaluationError(
      "already_evaluated",
      409,
      "Profile has already been evaluated.",
      { latestRun: normalizeRun(latest) },
    );
  }

  if (isStale(latest)) {
    await updateRun(latest.id, {
      status: "failed",
      stage_key: "failed",
      stage_label: "Evaluation interrupted",
      error_message: "The evaluation was interrupted.",
      completed_at: toIsoNow(),
    });
  } else if (isActive(latest)) {
    return {
      created: false,
      readiness,
      run: normalizeRun(latest),
    };
  }

  const run = await createRun(profileId, readiness);
  setTimeout(() => {
    void processEvaluationRun(run.id, profileId);
  }, 0);

  return {
    created: true,
    readiness,
    run: normalizeRun(run),
  };
}

module.exports = {
  EvaluationError,
  getEvaluationStatus,
  processEvaluationRun,
  startEvaluation,
};

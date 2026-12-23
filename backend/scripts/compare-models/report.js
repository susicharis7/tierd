/*
 * Turns comparison-run records into a scoreboard (report.md) and a flat CSV.
 * Pure functions only, so they can be unit-tested.
 */

const { DIMENSIONS, RUBRIC_VERSION } = require("../../services/developerAnalysis/rubric");

function mean(values) {
  const xs = values.filter((v) => Number.isFinite(v));
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null;
}

function ranks(values) {
  const order = values.map((v, i) => ({ v, i })).sort((a, b) => a.v - b.v);
  const result = new Array(values.length);
  let i = 0;
  while (i < order.length) {
    let j = i;
    while (j + 1 < order.length && order[j + 1].v === order[i].v) j += 1;
    const avgRank = (i + j) / 2 + 1;
    for (let k = i; k <= j; k += 1) result[order[k].i] = avgRank;
    i = j + 1;
  }
  return result;
}

/** Spearman rank correlation; null with fewer than 3 pairs or no variance. */
function spearman(xs, ys) {
  if (xs.length !== ys.length || xs.length < 3) return null;
  const rx = ranks(xs);
  const ry = ranks(ys);
  const mx = mean(rx);
  const my = mean(ry);
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < rx.length; i += 1) {
    num += (rx[i] - mx) * (ry[i] - my);
    dx += (rx[i] - mx) ** 2;
    dy += (ry[i] - my) ** 2;
  }
  if (dx === 0 || dy === 0) return null;
  return num / Math.sqrt(dx * dy);
}

function isValid(record) {
  return Boolean(
    record.ok &&
      record.analysis &&
      DIMENSIONS.every(({ key }) => Number.isInteger(record.analysis.grades?.[key]?.grade)),
  );
}

function round(value, digits = 2) {
  return value == null ? null : Math.round(value * 10 ** digits) / 10 ** digits;
}

function summarizeCandidate(candidate, records, profiles) {
  const own = records.filter((r) => r.candidateId === candidate.id);
  const valid = own.filter(isValid);

  // Per profile: average of the mean grade across valid repeats.
  const perProfile = profiles.map((p) => {
    const runs = valid.filter((r) => r.login === p.github);
    return { profile: p, meanGrade: mean(runs.map((r) => r.meanGrade)), runs };
  });

  const withExpected = perProfile.filter(
    (x) => x.meanGrade != null && Number.isFinite(x.profile.expected?.overall),
  );
  const maeOverall = mean(withExpected.map((x) => Math.abs(x.meanGrade - x.profile.expected.overall)));
  const rankCorrelation = spearman(
    withExpected.map((x) => x.profile.expected.overall),
    withExpected.map((x) => x.meanGrade),
  );

  const dimensionErrors = [];
  for (const x of perProfile) {
    const expectedGrades = x.profile.expected?.grades;
    if (!expectedGrades) continue;
    for (const run of x.runs) {
      for (const { key } of DIMENSIONS) {
        if (Number.isFinite(expectedGrades[key])) {
          dimensionErrors.push(Math.abs(run.analysis.grades[key].grade - expectedGrades[key]));
        }
      }
    }
  }

  // Stability: for profiles with 2+ valid repeats, average spread (max-min) per dimension.
  const spreads = [];
  for (const x of perProfile) {
    if (x.runs.length < 2) continue;
    for (const { key } of DIMENSIONS) {
      const gs = x.runs.map((r) => r.analysis.grades[key].grade);
      spreads.push(Math.max(...gs) - Math.min(...gs));
    }
  }

  const allGrades = valid.flatMap((r) => DIMENSIONS.map(({ key }) => r.analysis.grades[key]));
  const unsupported = allGrades.filter((g) => !g.supported).length;

  return {
    id: candidate.id,
    label: candidate.label ?? candidate.id,
    model: candidate.model,
    runs: own.length,
    validRuns: valid.length,
    validRate: own.length ? valid.length / own.length : null,
    maeOverall: round(maeOverall),
    maeDimensions: round(mean(dimensionErrors)),
    rankCorrelation: round(rankCorrelation),
    gradeSpread: round(mean(spreads)),
    unsupportedGradeRate: allGrades.length ? unsupported / allGrades.length : null,
    avgLatencyMs: Math.round(mean(own.map((r) => r.latencyMs)) ?? 0),
    avgCostUsd: mean(own.map((r) => r.costUsd)),
    totalCostUsd: own.reduce((sum, r) => sum + (r.costUsd ?? 0), 0),
    jsonModes: [...new Set(own.filter((r) => r.ok).map((r) => r.jsonMode))],
    fallbacks: own.filter((r) => r.fallbackUsed).length,
  };
}

const fmt = {
  num: (v, d = 2) => (v == null ? "–" : String(round(v, d))),
  pct: (v) => (v == null ? "–" : `${Math.round(v * 100)}%`),
  usd: (v) => (v == null ? "–" : `$${v < 0.01 ? v.toFixed(4) : v.toFixed(3)}`),
  sec: (ms) => (ms == null ? "–" : `${(ms / 1000).toFixed(1)}s`),
  cell: (s) => String(s ?? "").replace(/\|/g, "\\|").replace(/\n/g, " "),
};

function renderMarkdown({ startedAt, candidates, profiles, records }) {
  const summaries = candidates.map((c) => summarizeCandidate(c, records, profiles));
  const short = { shipping: "ship", depth: "depth", craft: "craft", iteration: "iter", collaboration: "collab" };
  const lines = [];

  lines.push("# Developer analysis: model comparison", "");
  lines.push(`Run ${startedAt} · rubric \`${RUBRIC_VERSION}\` · ${profiles.length} developers · ${candidates.length} models`, "");

  lines.push("## Scoreboard", "");
  lines.push("| Model | Valid | Error vs you (overall) | Error vs you (per grade) | Rank agreement | Repeat spread | Uncited grades | Avg time | Avg cost | JSON mode |");
  lines.push("|---|---|---|---|---|---|---|---|---|---|");
  for (const s of summaries) {
    lines.push(
      `| **${fmt.cell(s.label)}**<br>\`${fmt.cell(s.model)}\` | ${s.validRuns}/${s.runs} | ${fmt.num(s.maeOverall)} | ${fmt.num(s.maeDimensions)} | ${fmt.num(s.rankCorrelation)} | ${fmt.num(s.gradeSpread)} | ${fmt.pct(s.unsupportedGradeRate)} | ${fmt.sec(s.avgLatencyMs)} | ${fmt.usd(s.avgCostUsd)} | ${s.jsonModes.join(", ") || "–"}${s.fallbacks ? ` (${s.fallbacks} fallback)` : ""} |`,
    );
  }
  lines.push(
    "",
    "- **Error vs you:** average distance between the model's grades and the grades you put in `profiles.json` (1–5 scale). Lower is better.",
    "- **Rank agreement:** do the developers come out in the same order as yours? 1 = same order, 0 = unrelated. Needs at least 3 developers with an `expected.overall`.",
    "- **Repeat spread:** with `--repeat 2` or more, how much a grade moves between runs on the same input. Lower is more consistent.",
    "- **Uncited grades:** grades whose evidence didn't match anything in the evidence pack. Those count as neutral (3) for points.",
    "",
  );

  lines.push("## Per developer", "");
  for (const profile of profiles) {
    const exp = profile.expected ?? {};
    lines.push(`### ${profile.github}`, "");
    if (exp.overall != null || exp.notes) {
      lines.push(`Your rating: **${exp.overall ?? "–"}**${exp.notes ? ` · ${fmt.cell(exp.notes)}` : ""}`, "");
    }
    lines.push(`| Model | Archetype | ${DIMENSIONS.map((d) => short[d.key]).join(" | ")} | Mean | Points | Confidence | Time | Cost |`);
    lines.push(`|---|---|${DIMENSIONS.map(() => "---").join("|")}|---|---|---|---|---|`);
    const forProfile = records.filter((r) => r.login === profile.github);
    for (const r of forProfile) {
      const c = candidates.find((x) => x.id === r.candidateId);
      const name = `${fmt.cell(c?.label ?? r.candidateId)}${r.repeat > 1 ? ` #${r.repeat}` : ""}`;
      if (!isValid(r)) {
        lines.push(`| ${name} | ⚠️ ${fmt.cell(r.error ?? (r.issues ?? []).join("; ") ?? "invalid reply")} | ${DIMENSIONS.map(() => "–").join(" | ")} | – | – | – | ${fmt.sec(r.latencyMs)} | ${fmt.usd(r.costUsd)} |`);
        continue;
      }
      const grades = DIMENSIONS.map(({ key }) => {
        const g = r.analysis.grades[key];
        return g.supported ? String(g.grade) : `${g.grade}*`;
      });
      lines.push(
        `| ${name} | ${fmt.cell(r.analysis.archetype)} | ${grades.join(" | ")} | ${fmt.num(r.meanGrade)} | ${r.points > 0 ? "+" : ""}${r.points} | ${r.analysis.confidence} | ${fmt.sec(r.latencyMs)} | ${fmt.usd(r.costUsd)} |`,
      );
    }
    lines.push("", "\\* = no valid citation, counted as 3.", "");

    for (const r of forProfile.filter(isValid)) {
      const c = candidates.find((x) => x.id === r.candidateId);
      const a = r.analysis;
      lines.push(`<details><summary><b>${fmt.cell(c?.label ?? r.candidateId)}${r.repeat > 1 ? ` #${r.repeat}` : ""}</b>: full analysis</summary>`, "");
      lines.push(a.summary, "");
      if (a.primaryStack.length) lines.push(`**Stack:** ${a.primaryStack.join(", ")}`, "");
      for (const { key, title } of DIMENSIONS) {
        const g = a.grades[key];
        const cites = g.evidence.map((e) => `\`${e.repo}\`: ${e.detail}`).join("; ");
        lines.push(`- **${title} ${g.grade}**: ${g.rationale}${cites ? ` _(${cites})_` : ""}`);
      }
      lines.push("");
      if (a.standoutProjects.length) lines.push(`**Standout:** ${a.standoutProjects.map((p) => `\`${p.repo}\` (${p.why})`).join("; ")}`, "");
      if (a.strengths.length) lines.push("**Strengths**", ...a.strengths.map((s) => `- ${s}`), "");
      if (a.growthAreas.length) lines.push("**Growth areas**", ...a.growthAreas.map((s) => `- ${s}`), "");
      if (a.authenticityFlags.length) lines.push("**Flags**", ...a.authenticityFlags.map((s) => `- ${s}`), "");
      if (r.issues?.length) lines.push(`_Validation notes: ${r.issues.join("; ")}_`, "");
      if (r.fallbackUsed) lines.push(`_Served by fallback model \`${r.servedModel}\`._`, "");
      lines.push("</details>", "");
    }
  }

  return lines.join("\n");
}

function csvEscape(value) {
  const s = value == null ? "" : String(value);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function renderCsv(records) {
  const header = [
    "github", "candidate", "repeat", "ok", "valid", ...DIMENSIONS.map((d) => d.key),
    "mean_grade", "points", "confidence", "archetype", "latency_ms", "input_tokens",
    "output_tokens", "cost_usd", "json_mode", "served_model", "fallback_used", "error",
  ];
  const rows = records.map((r) => [
    r.login, r.candidateId, r.repeat, r.ok, isValid(r),
    ...DIMENSIONS.map(({ key }) => r.analysis?.grades?.[key]?.grade ?? ""),
    r.meanGrade ?? "", r.points ?? "", r.analysis?.confidence ?? "", r.analysis?.archetype ?? "",
    r.latencyMs, r.usage?.inputTokens ?? "", r.usage?.outputTokens ?? "", r.costUsd ?? "",
    r.jsonMode ?? "", r.servedModel ?? "", r.fallbackUsed ?? "", r.error ?? "",
  ]);
  return [header, ...rows].map((row) => row.map(csvEscape).join(",")).join("\n") + "\n";
}

module.exports = {
  isValid,
  renderCsv,
  renderMarkdown,
  spearman,
  summarizeCandidate,
};

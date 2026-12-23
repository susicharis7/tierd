/*
 * Checks a model's analysis against the evidence pack and turns the grades
 * into points. The model never outputs points: our code does the mapping,
 * so text in a README can't ask for a score.
 */

const { DIMENSIONS } = require("./rubric");

const DEFAULT_ADJUSTMENT_LIMIT = 60;
const NEUTRAL_GRADE = 3;
const CONFIDENCE_WEIGHT = Object.freeze({ low: 0.5, medium: 1, high: 1 });

function cleanString(value, max = 400) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max)}…` : trimmed;
}

function cleanStringList(value, maxItems, maxChars = 300) {
  if (!Array.isArray(value)) return [];
  return value.map((v) => cleanString(v, maxChars)).filter(Boolean).slice(0, maxItems);
}

function citableSources(evidence) {
  const sources = new Set(["profile"]);
  for (const repo of evidence?.repos ?? []) sources.add(repo.repo.toLowerCase());
  for (const pr of evidence?.pullRequestsToOtherReposLastYear ?? []) sources.add(pr.repo.toLowerCase());
  return sources;
}

/**
 * @returns {{ analysis: object|null, issues: string[], droppedCitations: number }}
 * `analysis.grades[key].supported` is false when the grade has no valid
 * citation; such grades count as neutral when computing points.
 */
function validateAnalysis(raw, evidence) {
  const issues = [];
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { analysis: null, issues: ["reply is not a JSON object"], droppedCitations: 0 };
  }

  const sources = citableSources(evidence);
  let droppedCitations = 0;
  const grades = {};

  for (const { key } of DIMENSIONS) {
    const entry = raw.grades?.[key];
    const grade = Number(entry?.grade);
    if (!Number.isInteger(grade) || grade < 1 || grade > 5) {
      issues.push(`${key}: missing or invalid grade`);
      grades[key] = { grade: null, rationale: "", evidence: [], supported: false };
      continue;
    }

    const citations = Array.isArray(entry.evidence) ? entry.evidence : [];
    const valid = citations
      .filter((c) => c && sources.has(String(c.repo ?? "").trim().toLowerCase()))
      .slice(0, 3)
      .map((c) => ({ repo: String(c.repo).trim(), detail: cleanString(c.detail, 300) }));
    droppedCitations += citations.length - valid.length;
    if (valid.length === 0) issues.push(`${key}: no citation matches the evidence pack`);

    grades[key] = {
      grade,
      rationale: cleanString(entry.rationale, 500),
      evidence: valid,
      supported: valid.length > 0,
    };
  }

  const confidence = ["low", "medium", "high"].includes(raw.confidence) ? raw.confidence : "low";
  if (confidence !== raw.confidence) issues.push("confidence: missing or invalid, treated as low");

  const repoNames = new Set((evidence?.repos ?? []).map((r) => r.repo.toLowerCase()));
  const standoutProjects = (Array.isArray(raw.standoutProjects) ? raw.standoutProjects : [])
    .filter((p) => p && repoNames.has(String(p.repo ?? "").trim().toLowerCase()))
    .slice(0, 3)
    .map((p) => ({ repo: String(p.repo).trim(), why: cleanString(p.why, 300) }));

  return {
    analysis: {
      summary: cleanString(raw.summary, 600),
      archetype: cleanString(raw.archetype, 120),
      primaryStack: cleanStringList(raw.primaryStack, 8, 40),
      grades,
      standoutProjects,
      strengths: cleanStringList(raw.strengths, 3),
      growthAreas: cleanStringList(raw.growthAreas, 3),
      authenticityFlags: cleanStringList(raw.authenticityFlags, 5),
      confidence,
    },
    issues,
    droppedCitations,
  };
}

/**
 * Mean grade (unsupported or invalid grades count as 3), mapped linearly:
 * 1 → -limit, 3 → 0, 5 → +limit. Low confidence halves the result.
 */
function gradesToAdjustment(analysis, limit = DEFAULT_ADJUSTMENT_LIMIT) {
  if (!analysis) return { meanGrade: null, points: 0 };
  const values = DIMENSIONS.map(({ key }) => {
    const g = analysis.grades?.[key];
    return g?.supported && Number.isInteger(g.grade) ? g.grade : NEUTRAL_GRADE;
  });
  const meanGrade = values.reduce((a, b) => a + b, 0) / values.length;
  const weight = CONFIDENCE_WEIGHT[analysis.confidence] ?? CONFIDENCE_WEIGHT.low;
  const raw = ((meanGrade - NEUTRAL_GRADE) / 2) * limit * weight;
  const points = Math.max(-limit, Math.min(limit, Math.round(raw)));
  return { meanGrade: Math.round(meanGrade * 100) / 100, points };
}

/** One dimension's share of the adjustment. The five shares add up to it. */
function gradePoints(entry, confidence, limit = DEFAULT_ADJUSTMENT_LIMIT) {
  if (!entry?.supported || !Number.isInteger(entry.grade)) return 0;
  const weight = CONFIDENCE_WEIGHT[confidence] ?? CONFIDENCE_WEIGHT.low;
  return (((entry.grade - NEUTRAL_GRADE) / 2) * limit * weight) / DIMENSIONS.length;
}

module.exports = {
  DEFAULT_ADJUSTMENT_LIMIT,
  gradePoints,
  validateAnalysis,
  gradesToAdjustment,
};

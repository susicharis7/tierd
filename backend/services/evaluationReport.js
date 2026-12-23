/*
 * Explains a finished evaluation: where every point came from and why. Built
 * from the saved run each time it is read, using the scoring code itself, so
 * the explanation can't drift from the score.
 */

const {
  PLACEMENT_VERSION,
  WEIGHTS,
  LIMITS,
  computePlacementBreakdown,
  communityUnits,
  curve,
  projectUnits,
} = require("./placementScore");
const { gradePoints } = require("./developerAnalysis/grading");
const { DIMENSIONS } = require("./developerAnalysis/rubric");

const LABELS = { github: "GitHub", projects: "Projects", community: "Community", trust: "Trust" };

function count(n, one, many = `${one}s`) {
  return `${Number(n).toLocaleString("en-US")} ${n === 1 ? one : many}`;
}

// "counted" explains a cap only to the people it affects.
function capped(value, cap) {
  return value > cap ? ` (up to ${cap} count)` : "";
}

/**
 * Splits a score earned by several things together in proportion to their
 * units. Rounds so that the parts always add up to the score.
 */
function splitPoints(score, items) {
  const total = items.reduce((sum, item) => sum + item.units, 0);
  let unitsSoFar = 0;
  let pointsSoFar = 0;
  return items.map(({ units, ...item }) => {
    unitsSoFar += units;
    const upToHere = total > 0 ? Math.round((score * unitsSoFar) / total) : 0;
    const points = upToHere - pointsSoFar;
    pointsSoFar = upToHere;
    return { ...item, points };
  });
}

function explainComponent({ source, score }, snapshot) {
  const n = (value) => Math.max(0, Number(value) || 0);
  const { github = {}, projects = {}, activity = {}, identity = {} } = snapshot;

  if (source === "github") {
    return [
      {
        label: "Consistency",
        detail: `${count(n(github.activeDays52w), "active day")} in the last year`,
        points: curve(github.activeDays52w, WEIGHTS.githubActiveDays),
        max: WEIGHTS.githubActiveDays.max,
      },
      {
        label: "Volume",
        detail: `${count(n(github.totalContributions52w), "contribution")} in the last year`,
        points: curve(github.totalContributions52w, WEIGHTS.githubContributions),
        max: WEIGHTS.githubContributions.max,
      },
    ];
  }
  if (source === "projects") {
    const only = (key) => projectUnits({ [key]: projects[key] });
    const cap = LIMITS.projects;
    return splitPoints(score, [
      { label: "Projects added", detail: `${n(projects.total)}${capped(n(projects.total), cap)}`, units: only("total") },
      { label: "With a live link", detail: `${n(projects.withLiveUrl)}${capped(n(projects.withLiveUrl), cap)}`, units: only("withLiveUrl") },
      { label: "Verified", detail: `${n(projects.verified)}${capped(n(projects.verified), cap)}`, units: only("verified") },
    ]);
  }
  if (source === "community") {
    const only = (key) => communityUnits({ [key]: activity[key] });
    return splitPoints(score, [
      { label: "Challenge entries", detail: `${n(activity.challengeSubmissions)}`, units: only("challengeSubmissions") },
      { label: "Challenge wins", detail: `${n(activity.challengeWins)}`, units: only("challengeWins") },
      { label: "Posts in the last 30 days", detail: `${n(activity.postsLast30d)}${capped(n(activity.postsLast30d), LIMITS.posts)}`, units: only("postsLast30d") },
      { label: "Followers", detail: `${n(activity.followers)}${capped(n(activity.followers), LIMITS.followers)}`, units: only("followers") },
    ]);
  }
  return [
    {
      label: "LinkedIn",
      detail: identity.hasLinkedinLinked ? "linked" : "not linked",
      points: identity.hasLinkedinLinked ? WEIGHTS.trust.linkedin : 0,
      max: WEIGHTS.trust.linkedin,
    },
    {
      label: "Profile verification",
      detail: identity.isProfileVerified ? "verified" : "not verified",
      points: identity.isProfileVerified ? WEIGHTS.trust.verifiedProfile : 0,
      max: WEIGHTS.trust.verifiedProfile,
    },
  ];
}

function joinNames(names) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

function summarizeGrades(grades) {
  const values = grades.map((g) => g.grade);
  const high = Math.max(...values);
  const low = Math.min(...values);
  if (high === low) return `All five grades were ${high}/5.`;
  const named = (value) => joinNames(grades.filter((g) => g.grade === value).map((g) => g.key));
  return `Strongest: ${named(high)} (${high}/5). Most room to grow: ${named(low)} (${low}/5).`;
}

/**
 * @param {object} run an evaluation_runs row
 * @returns {object|null} null when the run is unfinished or used older scoring
 */
function buildEvaluationReport(run) {
  const feedback = run?.ai_feedback;
  if (
    run?.status !== "completed" ||
    !feedback?.analysisVersion ||
    run.deterministic_breakdown?.version !== PLACEMENT_VERSION
  ) {
    return null;
  }

  const snapshot = run.signals ?? {};
  const breakdown = computePlacementBreakdown(snapshot);
  const components = breakdown.components.map((component) => ({
    key: component.source,
    label: LABELS[component.source] ?? component.source,
    points: component.score,
    max: component.max,
    parts: explainComponent(component, snapshot),
  }));

  const aiPoints = run.ai_adjustment ?? 0;
  const grades = DIMENSIONS.filter(({ key }) => Number.isInteger(feedback.grades?.[key]?.grade)).map(
    ({ key }) => {
      const item = feedback.grades[key];
      return {
        key,
        grade: item.grade,
        points: gradePoints(item, feedback.confidence),
        // Without a source we can check, a grade doesn't move the score.
        counted: item.supported === true,
        reason: item.rationale ?? "",
        evidence: item.evidence ?? [],
      };
    },
  );

  const sum = breakdown.totalScore + aiPoints;
  const placementScore = feedback.placementScore ?? sum;
  const top = [...components].sort((a, b) => b.points - a.points)[0];
  const ai =
    aiPoints === 0
      ? "The AI review didn't change it"
      : `The AI review ${aiPoints > 0 ? "added" : "took off"} ${Math.abs(aiPoints)}`;
  const summary = [
    `Your work and activity earned ${breakdown.totalScore.toLocaleString("en-US")} points. ${ai}, for a total of ${placementScore.toLocaleString("en-US")}.`,
  ];
  if (placementScore < sum) {
    summary.push("That is the most an evaluation can give. The top tier is earned afterwards.");
  }
  if (top.points > 0) {
    summary.push(`Your biggest source was ${top.label}, with ${top.points} of ${top.max} possible points.`);
  }
  if (grades.length > 0) summary.push(summarizeGrades(grades));

  return {
    summary,
    activityPoints: breakdown.totalScore,
    aiPoints,
    placementScore,
    components,
    grades,
    lowConfidence: feedback.confidence === "low",
  };
}

module.exports = { buildEvaluationReport, splitPoints };

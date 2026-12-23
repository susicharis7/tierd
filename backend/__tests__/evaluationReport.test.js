const { buildEvaluationReport, splitPoints } = require("../services/evaluationReport");
const { computePlacementBreakdown } = require("../services/placementScore");
const { gradesToAdjustment } = require("../services/developerAnalysis/grading");
const { DIMENSIONS } = require("../services/developerAnalysis/rubric");

const sum = (items) => items.reduce((total, item) => total + item.points, 0);

function run({ grades = [4, 4, 3, 4, 2], confidence = "high", unsupported = [], signals = {}, feedback = {} } = {}) {
  const snapshot = {
    github: { activeDays52w: 77, totalContributions52w: 412 },
    projects: { total: 9, withLiveUrl: 2, verified: 1 },
    activity: { challengeSubmissions: 1, challengeWins: 1, postsLast30d: 7, followers: 13 },
    identity: { hasLinkedinLinked: true, isProfileVerified: false },
    ...signals,
  };
  const analysis = {
    confidence,
    grades: Object.fromEntries(
      DIMENSIONS.map(({ key }, i) => [
        key,
        { grade: grades[i], supported: !unsupported.includes(key), rationale: `why ${key}`, evidence: [{ repo: "private-1", detail: "d" }] },
      ]),
    ),
  };
  return {
    status: "completed",
    signals: snapshot,
    deterministic_breakdown: computePlacementBreakdown(snapshot),
    ai_adjustment: gradesToAdjustment(analysis).points,
    ai_feedback: { analysisVersion: "v", ...analysis, ...feedback },
  };
}

test("every part adds up to its component, and components to the score", () => {
  const row = run();
  const report = buildEvaluationReport(row);
  for (const c of report.components) expect(sum(c.parts)).toBe(c.points);
  expect(sum(report.components)).toBe(row.deterministic_breakdown.totalScore);
  expect(report.placementScore).toBe(report.activityPoints + report.aiPoints);
});

test.each([
  [{}],
  [{ confidence: "low", grades: [5, 5, 4, 2, 1] }],
  [{ unsupported: ["craft", "shipping"], grades: [5, 1, 1, 4, 4] }],
])("grade points add up to the AI points: %j", (options) => {
  const row = run(options);
  expect(sum(buildEvaluationReport(row).grades)).toBe(row.ai_adjustment);
});

test("splitPoints never loses or invents a point", () => {
  for (let score = 0; score <= 60; score += 1) {
    const parts = splitPoints(score, [{ units: 1 }, { units: 0 }, { units: 3.5 }, { units: 7 }]);
    expect(sum(parts)).toBe(score);
    expect(parts[1].points).toBe(0);
    expect(parts.every((p) => p.points >= 0)).toBe(true);
  }
  expect(sum(splitPoints(0, [{ units: 0 }]))).toBe(0);
});

test("summary names the strongest and weakest grades and explains caps", () => {
  const report = buildEvaluationReport(run());
  expect(report.summary.join(" ")).toMatch(/AI review added 12/);
  expect(report.summary.at(-1)).toBe(
    "Strongest: shipping, depth and iteration (4/5). Most room to grow: collaboration (2/5).",
  );
  expect(report.components[1].parts[0].detail).toBe("9 (up to 6 count)");
  expect(buildEvaluationReport(run({ grades: [3, 3, 3, 3, 3] })).summary.join(" ")).toMatch(
    /didn't change it.*All five grades were 3\/5/,
  );
  expect(buildEvaluationReport(run({ grades: [1, 1, 1, 1, 1] })).summary[0]).toMatch(/took off 60/);
  expect(buildEvaluationReport(run({ feedback: { placementScore: 100 } })).summary[1]).toMatch(/most an evaluation can give/);
});

test("a grade without a source is shown but doesn't count", () => {
  const craft = buildEvaluationReport(run({ unsupported: ["craft"], grades: [3, 3, 1, 3, 3] })).grades[2];
  expect(craft).toMatchObject({ key: "craft", grade: 1, points: 0, counted: false });
});

test("no report for unfinished or older evaluations", () => {
  expect(buildEvaluationReport({ ...run(), status: "running" })).toBeNull();
  expect(buildEvaluationReport({ ...run(), ai_feedback: { summary: "old" } })).toBeNull();
  expect(buildEvaluationReport({ ...run(), deterministic_breakdown: { version: "placement-v1" } })).toBeNull();
  expect(buildEvaluationReport(null)).toBeNull();
});

/*
 * Placement score: the deterministic part of a profile's first evaluation.
 * See docs/TIERS.md ("Placement").
 *
 * Every component uses a saturating curve, value / (value + half): `half` is
 * the amount that earns 50% of the component's points, and the points
 * approach (but never reach) the maximum. This rewards breadth over grinding
 * one number. Spamming commits or projects runs into the curve quickly.
 *
 * The component maxima add up to less than the T0 (Architect) threshold on
 * purpose. Placement can put a builder anywhere in T3 to T1. T0 has to be
 * earned afterwards through the score ledger (challenges, posts, activity).
 */

const PLACEMENT_VERSION = "placement-v2";

const WEIGHTS = Object.freeze({
  // GitHub consistency: days with at least one contribution, last 52 weeks.
  githubActiveDays: { max: 600, half: 120 },
  // GitHub volume: total contributions, last 52 weeks. Weighted below
  // consistency so a burst of commits can't outrank steady work.
  githubContributions: { max: 250, half: 1000 },
  // Shipped work, in "project units" (see projectUnits).
  projects: { max: 500, half: 6 },
  // Tierd community: challenges, posts and followers, in "community units".
  community: { max: 250, half: 12 },
  // Flat trust bonuses. GitHub link and email 2FA are required to run an
  // evaluation at all, so they are gates, not points.
  trust: { linkedin: 25, verifiedProfile: 75 },
});

// Only this many projects (per kind) count, so filler projects stop paying.
const PROJECT_COUNT_CAP = 6;
const POSTS_30D_CAP = 12;
const FOLLOWERS_CAP = 100;

const MAX_DETERMINISTIC_SCORE =
  WEIGHTS.githubActiveDays.max +
  WEIGHTS.githubContributions.max +
  WEIGHTS.projects.max +
  WEIGHTS.community.max +
  WEIGHTS.trust.linkedin +
  WEIGHTS.trust.verifiedProfile;

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function saturate(value, half) {
  const v = num(value);
  return v / (v + half);
}

function curve(value, { max, half }) {
  return Math.round(max * saturate(value, half));
}

// Every project counts once. A live URL counts once more and a verified
// project twice more, each capped at PROJECT_COUNT_CAP.
function projectUnits({ total, withLiveUrl, verified }) {
  return (
    Math.min(num(total), PROJECT_COUNT_CAP) +
    Math.min(num(withLiveUrl), PROJECT_COUNT_CAP) +
    2 * Math.min(num(verified), PROJECT_COUNT_CAP)
  );
}

// A challenge submission is worth 2, a win 6, a post (last 30 days) 0.5 and
// every 10 followers 1.
function communityUnits({ challengeSubmissions, challengeWins, postsLast30d, followers }) {
  return (
    2 * num(challengeSubmissions) +
    6 * num(challengeWins) +
    0.5 * Math.min(num(postsLast30d), POSTS_30D_CAP) +
    Math.min(num(followers), FOLLOWERS_CAP) / 10
  );
}

/**
 * @param {object} snapshot result of get_profile_evaluation_signal_snapshot
 * @returns {{ version: string, totalScore: number, maxScore: number,
 *   components: Array<{ source: string, score: number, max: number, explanation: string }> }}
 */
function computePlacementBreakdown(snapshot) {
  const github = snapshot?.github ?? {};
  const projects = snapshot?.projects ?? {};
  const activity = snapshot?.activity ?? {};
  const identity = snapshot?.identity ?? {};

  const activeDays = num(github.activeDays52w);
  const contributions = num(github.totalContributions52w);

  const githubScore =
    curve(activeDays, WEIGHTS.githubActiveDays) +
    curve(contributions, WEIGHTS.githubContributions);

  const pUnits = projectUnits(projects);
  const projectsScore = curve(pUnits, WEIGHTS.projects);

  const cUnits = communityUnits(activity);
  const communityScore = curve(cUnits, WEIGHTS.community);

  const trustScore =
    (identity.hasLinkedinLinked ? WEIGHTS.trust.linkedin : 0) +
    (identity.isProfileVerified ? WEIGHTS.trust.verifiedProfile : 0);

  const components = [
    {
      source: "github",
      score: githubScore,
      max: WEIGHTS.githubActiveDays.max + WEIGHTS.githubContributions.max,
      explanation: `${activeDays} active days and ${contributions} contributions in the last 52 weeks.`,
    },
    {
      source: "projects",
      score: projectsScore,
      max: WEIGHTS.projects.max,
      explanation: `${num(projects.total)} projects, ${num(projects.withLiveUrl)} live, ${num(projects.verified)} verified.`,
    },
    {
      source: "community",
      score: communityScore,
      max: WEIGHTS.community.max,
      explanation: `${num(activity.challengeSubmissions)} challenge submissions, ${num(activity.challengeWins)} wins, ${num(activity.postsLast30d)} posts in 30 days, ${num(activity.followers)} followers.`,
    },
    {
      source: "trust",
      score: trustScore,
      max: WEIGHTS.trust.linkedin + WEIGHTS.trust.verifiedProfile,
      explanation: [
        identity.hasLinkedinLinked ? "LinkedIn linked" : "LinkedIn not linked",
        identity.isProfileVerified ? "profile verified" : "profile not verified",
      ].join(", ") + ".",
    },
  ];

  return {
    version: PLACEMENT_VERSION,
    totalScore: components.reduce((sum, c) => sum + c.score, 0),
    maxScore: MAX_DETERMINISTIC_SCORE,
    components,
  };
}

module.exports = {
  PLACEMENT_VERSION,
  WEIGHTS,
  MAX_DETERMINISTIC_SCORE,
  LIMITS: Object.freeze({
    projects: PROJECT_COUNT_CAP,
    posts: POSTS_30D_CAP,
    followers: FOLLOWERS_CAP,
  }),
  communityUnits,
  computePlacementBreakdown,
  curve,
  projectUnits,
};

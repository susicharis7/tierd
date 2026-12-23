const {
  MAX_DETERMINISTIC_SCORE,
  computePlacementBreakdown,
} = require("../services/placementScore");

// Mirrors public.tiers (supabase/036_define_tier_ladder.sql), for assertions only.
const LADDER = [
  { code: "T0", min: 1800 },
  { code: "T1", min: 1200 },
  { code: "T2", min: 400 },
  { code: "T3", min: 0 },
];

function tierFor(score) {
  return LADDER.find((t) => score >= t.min).code;
}

function snapshot({
  activeDays = 0,
  contributions = 0,
  projects = 0,
  live = 0,
  verifiedProjects = 0,
  submissions = 0,
  wins = 0,
  posts = 0,
  followers = 0,
  linkedin = false,
  verifiedProfile = false,
} = {}) {
  return {
    identity: {
      hasGithubLinked: true,
      hasEmail2faEnabled: true,
      hasLinkedinLinked: linkedin,
      isProfileVerified: verifiedProfile,
    },
    github: { activeDays52w: activeDays, totalContributions52w: contributions },
    projects: { total: projects, withLiveUrl: live, verified: verifiedProjects },
    activity: {
      challengeSubmissions: submissions,
      challengeWins: wins,
      postsLast30d: posts,
      followers,
    },
  };
}

const PERSONAS = {
  fresh: snapshot({ activeDays: 12, contributions: 30, projects: 1 }),
  hobbyist: snapshot({
    activeDays: 90, contributions: 350, projects: 2, live: 1,
    submissions: 1, posts: 2, followers: 5,
  }),
  steadyPro: snapshot({
    activeDays: 200, contributions: 1200, projects: 4, live: 2, verifiedProjects: 1,
    submissions: 3, posts: 6, followers: 25, linkedin: true,
  }),
  standout: snapshot({
    activeDays: 300, contributions: 2500, projects: 8, live: 5, verifiedProjects: 3,
    submissions: 8, wins: 2, posts: 12, followers: 120, linkedin: true, verifiedProfile: true,
  }),
  maxedOut: snapshot({
    activeDays: 365, contributions: 50000, projects: 99, live: 99, verifiedProjects: 99,
    submissions: 99, wins: 99, posts: 99, followers: 99999, linkedin: true, verifiedProfile: true,
  }),
  commitSpammer: snapshot({ activeDays: 60, contributions: 8000, projects: 1 }),
  projectSpammer: snapshot({ activeDays: 5, contributions: 10, projects: 40 }),
};

const score = (s) => computePlacementBreakdown(s).totalScore;

describe("placement score", () => {
  test.each([
    ["fresh", "T3"],
    ["hobbyist", "T2"],
    ["steadyPro", "T2"],
    ["standout", "T1"],
    ["maxedOut", "T1"],
    ["projectSpammer", "T3"],
  ])("%s places in %s", (persona, tier) => {
    expect(tierFor(score(PERSONAS[persona]))).toBe(tier);
  });

  test("placement alone can never reach the top tier", () => {
    expect(MAX_DETERMINISTIC_SCORE).toBeLessThan(LADDER[0].min);
    expect(score(PERSONAS.maxedOut)).toBeLessThanOrEqual(MAX_DETERMINISTIC_SCORE);
  });

  test("commit volume alone does not outrank steady, rounded work", () => {
    expect(score(PERSONAS.commitSpammer)).toBeLessThan(score(PERSONAS.steadyPro));
  });

  test("filler projects stop paying after the cap", () => {
    const six = score(snapshot({ projects: 6 }));
    expect(score(snapshot({ projects: 40 }))).toBe(six);
  });

  test("each signal only ever adds points", () => {
    const base = snapshot({ activeDays: 50, contributions: 200, projects: 2 });
    const baseScore = score(base);
    const bumps = [
      { activeDays: 51, contributions: 200, projects: 2 },
      { activeDays: 50, contributions: 201, projects: 2 },
      { activeDays: 50, contributions: 200, projects: 3 },
      { activeDays: 50, contributions: 200, projects: 2, live: 1 },
      { activeDays: 50, contributions: 200, projects: 2, verifiedProjects: 1 },
      { activeDays: 50, contributions: 200, projects: 2, wins: 1 },
      { activeDays: 50, contributions: 200, projects: 2, linkedin: true },
    ];
    for (const bump of bumps) {
      expect(score(snapshot(bump))).toBeGreaterThanOrEqual(baseScore);
    }
  });

  test("an empty or malformed snapshot scores zero instead of throwing", () => {
    expect(score({})).toBe(0);
    expect(score(null)).toBe(0);
    expect(
      score({ github: { activeDays52w: "abc", totalContributions52w: -5 } }),
    ).toBe(0);
  });

  test("breakdown keeps the shape the report UI reads", () => {
    const result = computePlacementBreakdown(PERSONAS.steadyPro);
    expect(result.components.map((c) => c.source)).toEqual([
      "github", "projects", "community", "trust",
    ]);
    for (const c of result.components) {
      expect(typeof c.score).toBe("number");
      expect(c.score).toBeLessThanOrEqual(c.max);
      expect(typeof c.explanation).toBe("string");
    }
    expect(result.totalScore).toBe(
      result.components.reduce((sum, c) => sum + c.score, 0),
    );
  });
});

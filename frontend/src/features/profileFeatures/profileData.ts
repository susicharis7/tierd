/**
 * Static profile content — mocks for slots we don't yet have backend data
 * for. Real stats (followers/following/tier/score/posts) come from
 * `useProfileProgressQuery`.
 */

export type ProjectAccent = "orange" | "plum" | "forest" | "tape" | "sage";

export interface MockProject {
  name: string;
  desc: string;
  stars: number;
  lang: string;
  accent: ProjectAccent;
  featured?: boolean;
  verified?: boolean;
}

export const mockProjects: MockProject[] = [
  {
    name: "NeuralDeploy",
    desc: "One-click ML model deployment. Next.js, Python, Docker.",
    stars: 412,
    lang: "TypeScript",
    accent: "orange",
    featured: true,
    verified: true,
  },
  {
    name: "FormForge",
    desc: "AI-powered form builder with validation generation.",
    stars: 187,
    lang: "Python",
    accent: "plum",
    verified: true,
  },
  {
    name: "PixelSync",
    desc: "Real-time collaborative design annotation tool.",
    stars: 156,
    lang: "Go",
    accent: "forest",
    verified: true,
  },
];

export const PROJECT_ACCENT_BG: Record<ProjectAccent, string> = {
  orange: "bg-orange",
  plum: "bg-plum",
  forest: "bg-forest",
  tape: "bg-tape",
  sage: "bg-sage",
};

export interface MockAchievement {
  title: string;
  desc: string;
  xp: string;
  tag: "WIN" | "STREAK" | "TIER";
}

export const mockAchievements: MockAchievement[] = [
  {
    title: "Won AI Challenge — Week 22",
    desc: "RAG pipeline scoring 94% on domain QA.",
    xp: "+250 XP",
    tag: "WIN",
  },
  {
    title: "7-Week Shipping Streak",
    desc: "Consecutive weekly verified commits.",
    xp: "+90 XP",
    tag: "STREAK",
  },
  {
    title: "Reached Tier 1",
    desc: "Top 5% of all ranked developers.",
    xp: "+500 XP",
    tag: "TIER",
  },
];

export const ACHIEVEMENT_TAG_BG: Record<MockAchievement["tag"], string> = {
  WIN: "bg-orange text-cream",
  STREAK: "bg-tape text-ink",
  TIER: "bg-forest text-cream",
};

export const TECH_OPTIONS = [
  "React",
  "TypeScript",
  "Node.js",
  "PostgreSQL",
  "Next.js",
  "Docker",
  "Python",
  "Rust",
  "Go",
  "AI/ML",
] as const;

export type TechOption = (typeof TECH_OPTIONS)[number];

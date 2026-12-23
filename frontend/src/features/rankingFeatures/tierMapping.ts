import type { Tier } from "../../components/tierd";

/*
 * Tier ladder — mirrors `public.tiers` (supabase/036_define_tier_ladder.sql)
 * and the landing-page Ladder section. See docs/TIERS.md.
 *
 * "UNRANKED" is not a score band: it means the profile has not completed an
 * evaluation run yet. Every evaluated builder holds one of T3–T0.
 */

export const TIER_BADGE_ORDER: Tier[] = ["T0", "T1", "T2", "T3", "UNRANKED"];

const UNRANKED: Tier = "UNRANKED";

const DEFAULT_TIER_NAMES: Record<Tier, string> = {
  T0: "Architect",
  T1: "Shipper",
  T2: "Builder",
  T3: "Apprentice",
  UNRANKED: "Unranked",
};

const DEFAULT_TIER_RANGES: Record<Tier, string> = {
  T0: "1800+",
  T1: "1200-1799",
  T2: "400-1199",
  T3: "0-399",
  UNRANKED: "evaluation pending",
};

function normalize(raw: string): string {
  return raw.trim().toLowerCase().replace(/\s+/g, "_");
}

export function mapTierToBadge(raw: string | null | undefined): Tier {
  if (!raw) return UNRANKED;

  const value = normalize(raw);
  if (value === "t0" || value === "architect") return "T0";
  if (value === "t1" || value === "shipper") return "T1";
  if (value === "t2" || value === "builder") return "T2";
  if (value === "t3" || value === "apprentice") return "T3";
  if (value === "unranked") return UNRANKED;

  // Legacy codes from the pre-036 ladder (may still exist in old leaderboard snapshots).
  if (value === "tier_1") return "T3";
  if (value === "tier_2") return "T2";
  if (value === "tier_3") return "T1";
  if (value === "tier_4" || value === "tier_5" || value === "aegis") return "T0";

  return UNRANKED;
}

export function getTierDisplayName(
  tier: Tier,
  fallbackName?: string | null,
): string {
  const trimmed = fallbackName?.trim();
  if (trimmed) return trimmed;
  return DEFAULT_TIER_NAMES[tier];
}

export function getTierRangeLabel(tier: Tier): string {
  return DEFAULT_TIER_RANGES[tier];
}

/**
 * Short glyph for large display type (hero tier numbers). "UNRANKED" is far too
 * wide for 80–96px display fonts, so it renders as a dash next to its name.
 */
export function getTierGlyph(tier: Tier): string {
  return tier === UNRANKED ? "—" : tier;
}

/**
 * `percentile` is "better than X% of builders" (100 = #1). Render it as the
 * share of the ladder at or above this builder, e.g. 89 → "TOP 11%".
 */
export function formatTopPercent(percentile: number): string {
  const top = Math.max(1, Math.round(100 - percentile));
  return `TOP ${Math.min(100, top)}%`;
}

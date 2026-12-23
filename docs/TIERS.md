# Tier Ladder

Tierd ranks builders by **points**, not ELO. A builder's score is the running
total of their score ledger (`public.score_events` → `public.profile_scores`):
GitHub activity, challenge participation and wins, posts and engagement, and
verification bonuses. Points are additive; nobody loses points because someone
else gained them.

The tier is derived from the total score.

| Code | Name       | Score range   | Badge style                 |
| ---- | ---------- | ------------- | --------------------------- |
| T3   | Apprentice | 0 – 399       | thin orange outline         |
| T2   | Builder    | 400 – 1,199   | orange outline              |
| T1   | Shipper    | 1,200 – 1,799 | solid orange                |
| T0   | Architect  | 1,800+        | dashed orange, locked badge |

## Unranked

`Unranked` is **not** a score band. It means the profile has not completed an
evaluation run yet (`public.profile_evaluation_state.has_completed_evaluation =
false`). Until then, public score, streak and tier are hidden behind the
evaluation gate (migration `033`). After the first completed evaluation, every
builder holds a tier, starting at T3 Apprentice.

## Placement (first evaluation)

Evaluation is a one-time placement (with one exception, see "Re-evaluation"). It sets the builder's starting score; after
that, the score only moves through the ledger.

**Gate.** Placement only runs once the builder has done four things: linked
GitHub, added a project, turned on email 2FA, and synced activity. Because
every evaluated builder has these, they earn no points.

**Score.** Each component is a saturating curve, `max × v / (v + half)`: a
builder earns half the points at `half` and approaches `max` without reaching
it. This rewards breadth over grinding one number.

| Component      | Max | Input                                                                                      | Half at |
| -------------- | --- | ------------------------------------------------------------------------------------------ | ------- |
| GitHub, consistency | 600 | active days, last 52 weeks                                                            | 120 days |
| GitHub, volume | 250 | contributions, last 52 weeks                                                               | 1,000   |
| Projects       | 500 | units: each project 1, live URL +1, verified +2 (each kind capped at 6 projects)           | 6 units |
| Community      | 250 | units: challenge submission 2, win 6, post in last 30 days 0.5 (max 12), 10 followers 1 (max 100) | 12 units |
| Trust          | 100 | flat: LinkedIn linked +25, verified profile +75                                            | –       |

After that, the AI review can move the result by at most **±60** points (see
below). The final score is clamped to `0 … (T0 minimum − 1)`. The written score event
replaces any points the builder earned before evaluation; those activities are
already counted in the Community component.

**Ceiling.** The components add up to at most 1,700, below T0's 1,800. Placement
can land a builder anywhere from T3 to T1. Architect is only earned afterwards,
through the ledger.

Reference placements (from `backend/__tests__/placementScore.test.js`):

| Profile                                                                           | Score | Tier |
| --------------------------------------------------------------------------------- | ----- | ---- |
| New: 12 active days, 30 contributions, 1 project                                  | ~130  | T3   |
| Hobbyist: 90 days, 350 contributions, 2 projects (1 live), 1 challenge            | ~545  | T2   |
| Steady pro: 200 days, 1,200 contributions, 4 projects (2 live, 1 verified), LinkedIn | ~945 | T2 |
| Standout: 300 days, 2,500 contributions, 8 projects, 2 challenge wins, verified   | ~1,275 | T1  |
| Commit burst: 60 days, 8,000 contributions, 1 project                             | ~495  | T2   |
| 40 filler projects, no activity                                                    | ~275  | T3   |

The code lives in `backend/services/placementScore.js`. If you change weights,
re-run the backend tests: the persona tests pin the placements above.

## AI review

`backend/services/developerAnalysis/` grades five things from 1 to 5: shipping,
depth, craft, iteration and collaboration.

- **Evidence:** up to 5 public repos, plus up to 5 private repos if the builder
  approved a summary ([GITHUB_APP.md](GITHUB_APP.md)). The GitHub account comes
  from the verified sign-in. Name, location and company are left out.
- **Points:** our code maps the average grade to points: 1 → −60, 3 → 0, 5 → +60.
  Grades without a valid source count as 3, and low confidence halves the result.
- **If the AI is unavailable,** the run fails, no score changes and the builder
  can try again.
- **Size:** evidence is trimmed to `ANALYSIS_MAX_EVIDENCE_CHARS` (default 14,000)
  to fit Groq's free limit of 8,000 tokens a minute. That also means about one
  evaluation a minute across all users. Raise it on a paid plan.

## Re-evaluation

Builders whose only result predates the AI review get one more evaluation. They
keep whichever score is higher. After that, evaluation is final.

## Rules

- **Placement:** the highest tier whose minimum score is ≤ the builder's total score.
- **Next tier:** the progress bar runs from the current tier's minimum to the next tier's minimum.
  For an Unranked profile, the next tier is T3 Apprentice: completing an evaluation unlocks it.
- **Percentile:** `percentile` is "better than X% of builders" (100 = #1). The UI shows it as
  `TOP (100 − percentile)%`.

## Where it lives

| Layer           | Location                                                                                                                           |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Source of truth | `public.tiers` rows, set in `supabase/036_define_tier_ladder.sql`                                                                  |
| Resolution      | `public.profile_scores_with_tier` and `public.profile_public_metrics` views                                                         |
| Backend         | `backend/services/evaluationService.js` (`getCurrentScoreTier`, records tier before and after each evaluation run; placement ceiling read from `public.tiers`) |
| Placement       | `backend/services/placementScore.js` (placement formula, see above)                                                                |
| Frontend        | `frontend/src/features/rankingFeatures/tierMapping.ts` (names, ranges, display glyph) and `frontend/src/components/LadderSection.tsx` (landing page) |

To change the ladder, update all four places together. The thresholds must
stay identical in the DB rows, `tierMapping.ts` and `LadderSection.tsx`.

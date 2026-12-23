# Ideas (not built yet)

Proposals we have discussed and parked. Nothing here is live. Current scoring is
described in [TIERS.md](TIERS.md). The AI analysis comes first.

## 1. Private work scan

**Problem:** developers whose work is in private company repos place too low,
because the AI analysis only reads public repos.

**Idea:** a scan the developer runs once on a repo they choose. Not a
background tracker, and not a measure of hours or keystrokes.

- Works offline: reads local git history and writes a small, readable summary
  file. The developer reviews it and uploads it themselves.
- Summary: active days, languages, rough mix of features, fixes and tests.
- Never included: code, file names, repo names, commit messages, company name.
- Never runs code, hooks or scripts from the scanned repo.
- Open source, signed releases, no silent updates, minimal dependencies.
- Developers must follow their employer's policy.

**Scoring:** git history can be faked, so results are labelled "self-reported"
and capped (suggested: 300 of the 600 GitHub consistency points). A verified
work email or coworker vouches could raise the cap.

**Before building:** show 5–10 enterprise developers the exact summary and ask
whether they would run it at work.

## 2. Weekly engagement points

**Problem:** migration `019` awards points instantly, with no cap. Repeated
like/unlike and repeated comments from one person both earn points every time.

**Idea:** replace the instant triggers with a weekly job.

- Recalculate from the likes, comments and posts that exist at that moment, and
  write only the difference from what was already awarded.
- Count one like and one commenter per person per post, from evaluated users only.
- Limit rewarded posts, use diminishing returns, and cap total engagement
  (suggested: 250 points).
- Finish before the weekly reset on Monday (suggested: Sunday 23:55 UTC).
- Show "pending" points during the week. Challenge points stay instant.

Engagement points could then go down when likes or posts are removed.

## 3. Reach

A separate rank or badge for audience, such as "Top 5% Reach", so popularity is
rewarded without deciding the tier. Reposts could count once that feature
exists. Impressions, and any X/Twitter stats, would be display only.

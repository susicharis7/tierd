# Developer-analysis model comparison

Runs the same developer evidence and rubric through several AI models and
writes a side-by-side report, so we pick the analysis model from real output
instead of benchmark rankings.

For each GitHub username it:

1. Collects an **evidence pack** from public GitHub data: profile, contribution
   totals, pull requests to other people's repos, and up to 5 repos (pinned
   first) with README, languages, top-level files, test/CI signals and recent
   commits. Private repos are always skipped.
2. Sends the evidence and the rubric (`services/developerAnalysis/rubric.js`)
   to every model, asking for JSON in a fixed schema.
3. Checks each reply (`grading.js`): grades must be 1–5 and cite a repo from the
   pack. Uncited grades count as neutral. Grades map to points in our code (±60),
   never in the model.
4. Writes `report.md` (scoreboard plus each model's full analysis), `results.csv`,
   and the raw replies.

## Setup

In `backend/.env`:

| Variable | Needed for |
|---|---|
| `GITHUB_TOKEN` | Always. A fine-grained token with no extra permissions (public read) is enough. |
| `GROQ_API_KEY` | The `groq-*` candidates (console.groq.com) |
| `GEMINI_API_KEY` | The `gemini-*` candidates (aistudio.google.com). The free tier is enough for testing. |

Then:

```bash
cd backend
cp scripts/compare-models/profiles.example.json scripts/compare-models/profiles.json
cp scripts/compare-models/candidates.example.json scripts/compare-models/candidates.json
```

- **profiles.json:** 10–20 developers you know well, from beginners to very
  strong. For each one, give your own `expected.overall` (1–5) and, if you like,
  per-dimension `grades`. Your ratings are the answer key: without them the
  report can show what models say, but not which one is right. Rate everyone
  before you look at any model output, and if two of you can rate, do it
  separately: how closely you agree with each other is the best a model can
  be expected to do.
- **candidates.json:** the models to compare: Groq's current Llama 8B as the
  baseline, Groq GPT-OSS 120B and 20B, and Gemini 3.5 and 2.5 Flash-Lite. Any
  OpenAI-compatible API can be added the same way. Model IDs and prices were
  current in December 2026; `--list-models <id>` prints what a provider serves
  now, and `pricePerMTokUsd` should match the provider's pricing page. Set
  `"enabled": false` to skip a candidate.

Both files are gitignored, as is `results/` (it holds other people's GitHub data).

## Run

```bash
npm run compare-models -- --dry-run          # evidence + prompts only, no model calls, no cost
npm run compare-models                       # all enabled candidates
npm run compare-models -- --repeat 2         # run each model twice to measure consistency
npm run compare-models -- --only groq-gpt-oss-120b,gemini-3.5-flash-lite
npm run compare-models -- --list-models gemini-3.5-flash-lite
npm run compare-models -- --max-repos 3      # smaller evidence packs
```

Start with `--dry-run` and read one prompt in `results/<time>/prompts/`. That is
exactly what every model sees.

## Reading the report

- **Error vs you:** lower is better. Below ~0.5 on the 1–5 scale is close agreement.
- **Rank agreement:** above ~0.7 means the model orders developers roughly like you do.
- **Repeat spread:** grades that move by 1+ between identical runs are too noisy for ranking.
- **Uncited grades:** a high rate means the model grades without grounding.
- Then read the full analyses for a few developers you know. The numbers say
  whether a model agrees with you; the text says whether developers would find
  it fair and useful.

## Notes

- Some providers support strict JSON schemas only on certain models. If a
  `json_schema` request is rejected, the tool retries once in plain JSON mode;
  the scoreboard's "JSON mode" column shows which mode was used.
- Gemini's free tier may use prompts to improve Google's products. The evidence
  is public GitHub data, but use a paid key once real users' data goes through it.

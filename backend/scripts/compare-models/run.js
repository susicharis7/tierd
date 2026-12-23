#!/usr/bin/env node
/*
 * Developer-analysis model comparison. Runs the same evidence pack and rubric
 * through several models and writes a side-by-side report.
 *
 * Usage (from backend/):
 *   npm run compare-models -- --dry-run
 *   npm run compare-models
 *   npm run compare-models -- --repeat 2 --only groq-current,groq-gpt-oss-120b
 *   npm run compare-models -- --list-models groq-current
 *
 * See scripts/compare-models/README.md.
 */

const fs = require("fs");
const path = require("path");
require("dotenv").config({ path: path.join(__dirname, "..", "..", ".env"), quiet: true });

const { fetchDeveloperEvidence } = require("../../services/developerAnalysis/githubEvidence");
const { SYSTEM_PROMPT, ANALYSIS_SCHEMA, buildUserMessage } = require("../../services/developerAnalysis/rubric");
const { validateAnalysis, gradesToAdjustment } = require("../../services/developerAnalysis/grading");
const { callCandidate, listModels } = require("../../services/developerAnalysis/providers");
const { renderMarkdown, renderCsv } = require("./report");

const HERE = __dirname;

function parseArgs(argv) {
  const args = { repeat: 1, maxRepos: 5, dryRun: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => argv[++i];
    if (arg === "--profiles") args.profiles = next();
    else if (arg === "--candidates") args.candidates = next();
    else if (arg === "--only") args.only = next().split(",").map((s) => s.trim());
    else if (arg === "--repeat") args.repeat = Math.max(1, Number(next()) || 1);
    else if (arg === "--max-repos") args.maxRepos = Math.max(1, Number(next()) || 5);
    else if (arg === "--dry-run") args.dryRun = true;
    else if (arg === "--list-models") args.listModels = next();
    else if (arg === "--help" || arg === "-h") args.help = true;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return args;
}

function loadJson(preferred, fallbackExample) {
  const file = preferred ?? (fs.existsSync(path.join(HERE, fallbackExample.replace(".example", "")))
    ? path.join(HERE, fallbackExample.replace(".example", ""))
    : path.join(HERE, fallbackExample));
  return { file, data: JSON.parse(fs.readFileSync(file, "utf8")) };
}

function isRunnable(candidate) {
  return candidate.enabled !== false && candidate.model && !/^REPLACE/i.test(candidate.model);
}

function slug(value) {
  return String(value).replace(/[^a-z0-9._-]+/gi, "_");
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    console.log(fs.readFileSync(path.join(HERE, "README.md"), "utf8"));
    return;
  }

  const { file: candidatesFile, data: allCandidates } = loadJson(args.candidates, "candidates.example.json");

  if (args.listModels) {
    const candidate = allCandidates.find((c) => c.id === args.listModels);
    if (!candidate) throw new Error(`No candidate with id "${args.listModels}" in ${candidatesFile}`);
    const ids = await listModels(candidate);
    console.log(ids.join("\n"));
    return;
  }

  const githubToken = (process.env.GITHUB_TOKEN ?? "").trim();
  if (!githubToken) {
    throw new Error("Set GITHUB_TOKEN in backend/.env (a token with public read access is enough).");
  }

  const { file: profilesFile, data: profiles } = loadJson(args.profiles, "profiles.example.json");
  const usableProfiles = profiles.filter((p) => p.github && !/^REPLACE/i.test(p.github));
  if (usableProfiles.length === 0) {
    throw new Error(`Add GitHub usernames to ${profilesFile} (copy profiles.example.json to profiles.json).`);
  }

  const candidates = allCandidates
    .filter(isRunnable)
    .filter((c) => !args.only || args.only.includes(c.id));
  if (!args.dryRun && candidates.length === 0) {
    throw new Error(`No runnable candidates in ${candidatesFile}. Set real model IDs (see --list-models).`);
  }

  const startedAt = new Date().toISOString();
  const outDir = path.join(HERE, "results", startedAt.replace(/[:.]/g, "-"));
  for (const sub of ["evidence", "prompts", "runs"]) fs.mkdirSync(path.join(outDir, sub), { recursive: true });

  console.log(`Profiles:   ${profilesFile} (${usableProfiles.length})`);
  console.log(`Candidates: ${candidatesFile} (${args.dryRun ? "dry run, no model calls" : candidates.map((c) => c.id).join(", ")})`);
  console.log(`Output:     ${outDir}\n`);

  const records = [];
  for (const profile of usableProfiles) {
    process.stdout.write(`▸ ${profile.github}: collecting evidence… `);
    let evidence;
    try {
      evidence = await fetchDeveloperEvidence(profile.github, githubToken, { maxRepos: args.maxRepos });
    } catch (err) {
      console.log(`failed: ${err.message}`);
      continue;
    }
    const user = buildUserMessage(evidence);
    fs.writeFileSync(path.join(outDir, "evidence", `${slug(profile.github)}.json`), JSON.stringify(evidence, null, 2));
    fs.writeFileSync(path.join(outDir, "prompts", `${slug(profile.github)}.txt`), `${SYSTEM_PROMPT}\n\n---\n\n${user}`);
    console.log(`${evidence.repos.length} repos, ~${Math.round((SYSTEM_PROMPT.length + user.length) / 4).toLocaleString()} tokens`);

    if (args.dryRun) continue;

    for (let repeat = 1; repeat <= args.repeat; repeat += 1) {
      // Different providers in parallel; repeats one after another.
      const results = await Promise.all(
        candidates.map(async (candidate) => {
          const response = await callCandidate(candidate, { system: SYSTEM_PROMPT, user, schema: ANALYSIS_SCHEMA });
          const { analysis, issues, droppedCitations } = response.ok
            ? validateAnalysis(response.parsed, evidence)
            : { analysis: null, issues: [], droppedCitations: 0 };
          const { meanGrade, points } = gradesToAdjustment(analysis);
          const record = {
            login: profile.github,
            candidateId: candidate.id,
            repeat,
            ok: response.ok,
            error: response.error ?? null,
            latencyMs: response.latencyMs,
            costUsd: response.costUsd ?? null,
            usage: response.usage ?? null,
            jsonMode: response.jsonMode ?? null,
            servedModel: response.servedModel ?? null,
            fallbackUsed: response.fallbackUsed ?? false,
            finishReason: response.finishReason ?? null,
            issues,
            droppedCitations,
            analysis,
            meanGrade,
            points,
          };
          fs.writeFileSync(
            path.join(outDir, "runs", `${slug(profile.github)}__${slug(candidate.id)}__${repeat}.json`),
            JSON.stringify({ ...record, rawReply: response.rawText ?? null }, null, 2),
          );
          return record;
        }),
      );
      for (const r of results) {
        const status = r.ok && r.analysis ? `mean ${r.meanGrade}, ${r.points >= 0 ? "+" : ""}${r.points} pts` : `✗ ${r.error ?? r.issues.join("; ")}`;
        console.log(`    ${r.candidateId}${args.repeat > 1 ? ` #${repeat}` : ""}: ${status} (${(r.latencyMs / 1000).toFixed(1)}s)`);
      }
      records.push(...results);
    }
  }

  if (args.dryRun) {
    console.log(`\nDry run done. Evidence packs and full prompts are in ${outDir}`);
    return;
  }

  const reportPath = path.join(outDir, "report.md");
  fs.writeFileSync(reportPath, renderMarkdown({ startedAt, candidates, profiles: usableProfiles, records }));
  fs.writeFileSync(path.join(outDir, "results.csv"), renderCsv(records));
  console.log(`\nReport: ${reportPath}`);
}

main().catch((err) => {
  console.error(`\nError: ${err.message}`);
  process.exitCode = 1;
});

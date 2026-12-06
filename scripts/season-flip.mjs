#!/usr/bin/env node
// Season flip (decision D4): the single documented step that turns the paused
// offseason site into the 2027 in-season pipeline. See HANDOFF.md
// "Flip to 2027 (one step)".
//
//   node scripts/season-flip.mjs                 # dry run: print every change
//   node scripts/season-flip.mjs --apply         # write the changes
//   node scripts/season-flip.mjs --apply --phase regular --season 2027
//
// What it changes (and nothing else):
//   1. config.mjs DEFAULT_SEASON_PHASE "offseason" -> --phase (default spring).
//   2. Season files: data/phillies-2026*.json and calendar/phillies-2026-all.ics
//      paths -> --season in the pipeline, the client pages, publish.yml's
//      persist list and the tests that pin them; CANONICAL_SCHEDULE_SEASON too.
//      The 2026 files themselves stay in the repo as history.
//   3. publish.yml: uncomments the 2027 schedule block.
// It does not commit, push, dispatch, remove the Hot Stove splash, or touch
// email. Afterwards: npm test, commit on a branch, merge, dispatch once.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

export const SEASON_FILE_TARGETS = [
  "shared/phillies-schedule.mjs",
  "canonical-schedule.mjs",
  "render.mjs",
  "verify.mjs",
  "dashboard/dashboard.js",
  "dashboard/innings/innings.js",
  "dashboard/season/season.js",
  "dashboard/season/index.html",
  "schedule/schedule.js",
  "schedule/index.html",
  "shared/dashboard-state.mjs",
  ".github/workflows/publish.yml",
  "test/pipeline-smoke.test.mjs",
  "test/reliability/publish-persist.test.mjs",
];
export const CONFIG_FILE = "config.mjs";
export const PUBLISH_WORKFLOW = ".github/workflows/publish.yml";
const VALID_PHASES = ["spring", "regular", "postseason"];

// Only season-artifact paths roll; other "2026" text (e.g. the legacy
// mlb-ballparks-quest URL, history in docs) is left alone.
export function rollSeasonPaths(text, from, to) {
  const pattern = new RegExp(`phillies-${from}(\\.json|-audit\\.json|-overrides\\.json|-all\\.ics|\\\\\\.json|-audit\\\\\\.json|-all\\\\\\.ics)`, "g");
  let out = text.replace(pattern, (_match, suffix) => `phillies-${to}${suffix}`);
  out = out.replace(new RegExp(`CANONICAL_SCHEDULE_SEASON = ${from};`), `CANONICAL_SCHEDULE_SEASON = ${to};`);
  return out;
}

export function setDefaultPhase(text, phase) {
  return text.replace(/export const DEFAULT_SEASON_PHASE = "[a-z]+";/, `export const DEFAULT_SEASON_PHASE = "${phase}";`);
}

export function enableSchedule(text) {
  const lines = text.split("\n");
  const begin = lines.findIndex((line) => line.includes("# BEGIN 2027 SCHEDULE"));
  const end = lines.findIndex((line) => line.includes("# END 2027 SCHEDULE"));
  if (begin < 0 || end < begin) return text;
  for (let i = begin + 1; i < end; i += 1) {
    const match = lines[i].match(/^(\s*)# (schedule:|  - cron: .*)$/);
    if (match) lines[i] = `${match[1]}${match[2]}`;
  }
  return lines.join("\n");
}

export function planFlip({ root = ".", phase = "spring", from = 2026, to = 2027 } = {}) {
  if (!VALID_PHASES.includes(phase)) throw new Error(`--phase must be one of ${VALID_PHASES.join(", ")}`);
  const changes = [];
  const read = (rel) => readFileSync(join(root, rel), "utf8");
  const files = new Map();
  const stage = (rel, next) => {
    const before = files.get(rel) ?? read(rel);
    if (next !== before) files.set(rel, next);
  };
  stage(CONFIG_FILE, setDefaultPhase(read(CONFIG_FILE), phase));
  for (const rel of SEASON_FILE_TARGETS) {
    if (!existsSync(join(root, rel))) {
      changes.push({ file: rel, note: "missing, skipped" });
      continue;
    }
    stage(rel, rollSeasonPaths(files.get(rel) ?? read(rel), from, to));
  }
  stage(PUBLISH_WORKFLOW, enableSchedule(files.get(PUBLISH_WORKFLOW) ?? read(PUBLISH_WORKFLOW)));
  for (const [rel, next] of files) {
    const before = read(rel).split("\n");
    const after = next.split("\n");
    const changed = after.filter((line, i) => line !== before[i]).length;
    changes.push({ file: rel, note: `${changed} line(s)` });
  }
  const warnings = [];
  if (existsSync(join(root, "hot-stove"))) warnings.push("hot-stove/ splash is still in the repo: remove it first (HANDOFF.md, by Feb 1).");
  return { files, changes, warnings };
}

function parseArgs(argv) {
  const get = (name, fallback) => {
    const i = argv.indexOf(name);
    return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
  };
  return {
    apply: argv.includes("--apply"),
    phase: get("--phase", "spring"),
    to: Number(get("--season", 2027)),
    from: Number(get("--from", 2026)),
    root: get("--root", "."),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = parseArgs(process.argv.slice(2));
  const { files, changes, warnings } = planFlip(args);
  console.log(`Season flip: phase=${args.phase}, season ${args.from} -> ${args.to}${args.apply ? "" : " (dry run)"}`);
  for (const change of changes) console.log(`  ${change.file}: ${change.note}`);
  for (const warning of warnings) console.log(`  WARNING: ${warning}`);
  if (args.apply) {
    for (const [rel, next] of files) writeFileSync(join(args.root, rel), next, "utf8");
    console.log("Written. Next: npm test, commit on a branch, merge, then dispatch Publish once (issue_mode=live).");
  } else {
    console.log("Nothing written. Re-run with --apply.");
  }
}

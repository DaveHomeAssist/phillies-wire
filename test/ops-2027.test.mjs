// 2027 prep: workflow YAML parse checks (incident I-6), the pipeline-failure
// alert (decision D3) and the one-step season flip (decision D4).
import assert from "node:assert/strict";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

import { buildIssueBody, consecutiveFailures, decideAlerts, readDegradedClaims } from "../scripts/pipeline-alert.mjs";
import { CONFIG_FILE, enableSchedule, planFlip, rollSeasonPaths, SEASON_FILE_TARGETS } from "../scripts/season-flip.mjs";

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (error) {
    failures += 1;
    console.error(`not ok - ${name}`);
    console.error(error);
  }
}
process.on("exit", () => {
  if (failures) process.exitCode = 1;
});

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const WORKFLOWS = join(ROOT, ".github/workflows");
const readWorkflow = (name) => readFileSync(join(WORKFLOWS, name), "utf8");
const triggers = (doc) => doc.on ?? doc[true] ?? {};

// ---- I-6: every workflow must parse (a duplicate key broke every run Aug 26) ----

test("every workflow parses as strict YAML with no duplicate keys", () => {
  for (const file of readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/.test(f))) {
    const doc = parse(readWorkflow(file), { uniqueKeys: true, strict: true });
    assert.ok(doc?.jobs && Object.keys(doc.jobs).length, `${file} has no jobs`);
  }
});

test("publish.yml stays manual-only until the flip, with no pull_request trigger", () => {
  const doc = parse(readWorkflow("publish.yml"));
  const on = triggers(doc);
  const flipped = Boolean(on.schedule);
  if (!flipped) assert.deepEqual(Object.keys(on), ["workflow_dispatch"]);
  assert.equal(on.pull_request, undefined, "self-hosted jobs must never run PR code");
  assert.equal(on.pull_request_target, undefined);
});

test("publish.yml: runner variable with hosted fallback, alert step, issues permission", () => {
  const doc = parse(readWorkflow("publish.yml"));
  assert.equal(doc.jobs.build["runs-on"], "${{ fromJSON(vars.PW_RUNS_ON || '\"ubuntu-latest\"') }}");
  assert.equal(doc.permissions.issues, "write");
  const steps = doc.jobs.build.steps;
  const alert = steps.find((step) => step.name === "Pipeline alert");
  assert.ok(alert, "Pipeline alert step missing");
  assert.equal(alert.if, "always()");
  assert.equal(alert["continue-on-error"], true);
  assert.equal(steps.at(-1).name, "Pipeline alert", "alert must run last");
});

test("the disabled 2027 schedule block uncomments into valid crons", () => {
  const text = enableSchedule(readWorkflow("publish.yml"));
  const on = triggers(parse(text, { uniqueKeys: true }));
  assert.deepEqual(on.schedule.map((entry) => entry.cron), ["0 13 * * *", "*/15 16-23,0-6 * * *"]);
  assert.ok(on.workflow_dispatch, "manual dispatch must survive the flip");
});

test("deploy-pages-static only fires on the Hot Stove paths", () => {
  const on = triggers(parse(readWorkflow("deploy-pages-static.yml")));
  assert.deepEqual(on.push.paths, ["hot-stove/**", "scripts/assemble-site-static.mjs", ".github/workflows/deploy-pages-static.yml"]);
});

// ---- D3: pipeline-failure alert ----

test("one or two failed runs are logged only; the third opens the issue", () => {
  assert.equal(consecutiveFailures("failure", []), 1);
  assert.equal(consecutiveFailures("failure", ["failure", "cancelled", "failure", "success"]), 3);
  assert.equal(consecutiveFailures("success", ["failure"]), 0);
  assert.deepEqual(decideAlerts({ outcome: "failure", priorConclusions: ["success"] }).map((a) => a.action), ["log"]);
  assert.deepEqual(decideAlerts({ outcome: "failure", priorConclusions: ["failure", "success"] }).map((a) => a.action), ["log"]);
  const third = decideAlerts({ outcome: "failure", priorConclusions: ["failure", "failure", "success"] });
  assert.deepEqual(third.map((a) => [a.action, a.kind]), [["open", "failure"]]);
  const fourth = decideAlerts({ outcome: "failure", priorConclusions: ["failure", "failure", "failure"], openKinds: ["failure"] });
  assert.deepEqual(fourth.map((a) => a.action), ["comment"]);
});

test("recovery closes the open issue; degraded daily editions get their own issue", () => {
  assert.deepEqual(decideAlerts({ outcome: "success", openKinds: ["failure"] }).map((a) => [a.action, a.kind]), [["close", "failure"]]);
  assert.deepEqual(decideAlerts({ outcome: "success", degradedClaims: ["x"] }).map((a) => [a.action, a.kind]), [["open", "degraded"]]);
  assert.deepEqual(decideAlerts({ outcome: "success", degradedClaims: ["x"], issueMode: "live" }), []);
  assert.deepEqual(decideAlerts({ outcome: "success", openKinds: ["degraded"] }).map((a) => [a.action, a.kind]), [["close", "degraded"]]);
  assert.deepEqual(decideAlerts({ outcome: "cancelled" }).map((a) => a.action), ["log"]);
});

test("alert body names the run and never an email address", () => {
  const body = buildIssueBody({ kind: "failure", reason: "3 consecutive failed runs", runUrl: "https://github.com/o/r/actions/runs/1", editionDate: "2027-03-25" });
  assert.match(body, /actions\/runs\/1/);
  assert.match(body, /Edition: 2027-03-25/);
  assert.doesNotMatch(body, /@[a-z0-9-]+\.[a-z]/i);
  assert.deepEqual(readDegradedClaims("/nonexistent/accuracy.json"), []);
});

// ---- D4: one-step season flip ----

test("season roll touches only season artifact paths", () => {
  const sample = [
    'const SCHEDULE_URL = "../data/phillies-2026.json";',
    "calendar/phillies-2026-all.ics data/phillies-2026-audit.json data/phillies-2026-overrides.json",
    "assert.match(block, /data\\/phillies-2026\\.json/);",
    "https://davehomeassist.github.io/mlb-ballparks-quest/phillies-2026-schedule.html",
    "export const CANONICAL_SCHEDULE_SEASON = 2026;",
    "COMPLETED_SEASON = 2026",
  ].join("\n");
  const out = rollSeasonPaths(sample, 2026, 2027).split("\n");
  assert.equal(out[0], 'const SCHEDULE_URL = "../data/phillies-2027.json";');
  assert.equal(out[1], "calendar/phillies-2027-all.ics data/phillies-2027-audit.json data/phillies-2027-overrides.json");
  assert.equal(out[2], "assert.match(block, /data\\/phillies-2027\\.json/);");
  assert.match(out[3], /phillies-2026-schedule\.html/, "external legacy URL must not roll");
  assert.equal(out[4], "export const CANONICAL_SCHEDULE_SEASON = 2027;");
  assert.equal(out[5], "COMPLETED_SEASON = 2026");
});

test("flip --apply on a scratch copy: spring phase, 2027 files, schedule on", () => {
  const scratch = mkdtempSync(join(tmpdir(), "pw-flip-"));
  try {
    for (const rel of [CONFIG_FILE, ...SEASON_FILE_TARGETS]) {
      mkdirSync(dirname(join(scratch, rel)), { recursive: true });
      cpSync(join(ROOT, rel), join(scratch, rel));
    }
    const { files } = planFlip({ root: scratch, phase: "spring" });
    const config = files.get(CONFIG_FILE) ?? readFileSync(join(scratch, CONFIG_FILE), "utf8");
    assert.match(config, /export const DEFAULT_SEASON_PHASE = "spring";/);
    for (const rel of SEASON_FILE_TARGETS) {
      const text = files.get(rel) ?? readFileSync(join(scratch, rel), "utf8");
      assert.doesNotMatch(text, /phillies-2026(\.json|-all\.ics|-audit\.json|-overrides\.json)/, `${rel} still points at 2026`);
    }
    const workflow = parse(files.get(".github/workflows/publish.yml") ?? readFileSync(join(scratch, ".github/workflows/publish.yml"), "utf8"), { uniqueKeys: true });
    assert.equal(triggers(workflow).schedule.length, 2);
    assert.throws(() => planFlip({ root: scratch, phase: "offseason" }), /--phase/);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("dry run against the real repo writes nothing and the repo is still offseason", () => {
  const before = readFileSync(join(ROOT, CONFIG_FILE), "utf8");
  planFlip({ root: ROOT });
  assert.equal(readFileSync(join(ROOT, CONFIG_FILE), "utf8"), before);
});

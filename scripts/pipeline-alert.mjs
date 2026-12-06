#!/usr/bin/env node
// Pipeline-failure alert (2027 prep, decision D3; 2026 pattern "no alert route").
//
// Runs as the last step of publish.yml with `if: always()`. It never fails the
// workflow. Classes and actions:
//   failure   - after PIPELINE_ALERT_THRESHOLD consecutive failed runs (this one
//               included), open the "pipeline-failure" issue or comment on it.
//               A single failed run is only logged.
//   degraded  - a daily edition that published with degraded fact-check claims
//               opens/updates its own issue (one comment per edition date).
//   recovery  - a clean successful run closes any open alert issue.
// Wire Desk reads the open issues and batches them to Sgt Pepper. Nothing goes
// to Dave directly, and nothing is emailed.
//
// Env: GITHUB_TOKEN (or GH_TOKEN), GITHUB_REPOSITORY, GITHUB_RUN_ID,
// GITHUB_SERVER_URL, PIPELINE_OUTCOME (job.status), ISSUE_MODE,
// PIPELINE_ALERT_DRY_RUN=1 to print the plan without calling GitHub.
import { existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { PIPELINE_ALERTS_ENABLED, PIPELINE_ALERT_THRESHOLD } from "../config.mjs";
import { DEGRADED_TITLE_PREFIX } from "../shared/factcheck-policy.mjs";

export const ALERT_LABEL = "pipeline-failure";
export const ISSUE_TITLES = {
  failure: "Pipeline failure: Publish Phillies Wire",
  degraded: "Degraded publish: fact-check claims published as unverified",
};
const WORKFLOW_FILE = "publish.yml";
const ACCURACY_FILE = "./dashboard/accuracy/accuracy.json";

// Counts the current run plus the unbroken run of failures before it.
export function consecutiveFailures(currentOutcome, priorConclusions = []) {
  if (currentOutcome !== "failure") return 0;
  let count = 1;
  for (const conclusion of priorConclusions) {
    if (conclusion === "failure") count += 1;
    else if (conclusion === "cancelled" || conclusion === "skipped") continue;
    else break;
  }
  return count;
}

// Pure decision. Returns a list of { action, kind, reason }.
export function decideAlerts({
  outcome,
  priorConclusions = [],
  degradedClaims = [],
  issueMode = "daily",
  threshold = PIPELINE_ALERT_THRESHOLD,
  openKinds = [],
} = {}) {
  const actions = [];
  const failures = consecutiveFailures(outcome, priorConclusions);
  if (outcome === "failure") {
    if (failures >= threshold) {
      actions.push({ action: openKinds.includes("failure") ? "comment" : "open", kind: "failure", reason: `${failures} consecutive failed runs` });
    } else {
      actions.push({ action: "log", kind: "failure", reason: `${failures} consecutive failed run(s), below the threshold of ${threshold}` });
    }
    return actions;
  }
  if (outcome !== "success") {
    actions.push({ action: "log", kind: "none", reason: `run outcome ${outcome || "unknown"}` });
    return actions;
  }
  if (openKinds.includes("failure")) {
    actions.push({ action: "close", kind: "failure", reason: "a run succeeded" });
  }
  if (degradedClaims.length && issueMode === "daily") {
    actions.push({ action: openKinds.includes("degraded") ? "comment" : "open", kind: "degraded", reason: `${degradedClaims.length} degraded claim(s)` });
  } else if (!degradedClaims.length && issueMode === "daily" && openKinds.includes("degraded")) {
    actions.push({ action: "close", kind: "degraded", reason: "the daily edition published with no degraded claims" });
  }
  return actions;
}

export function readDegradedClaims(path = ACCURACY_FILE) {
  if (!existsSync(path)) return [];
  try {
    const report = JSON.parse(readFileSync(path, "utf8"));
    return (report.sections ?? [])
      .flatMap((section) => section.items ?? [])
      .filter((item) => String(item?.claim ?? "").startsWith(DEGRADED_TITLE_PREFIX))
      .map((item) => item.claim.slice(DEGRADED_TITLE_PREFIX.length));
  } catch {
    return [];
  }
}

export function buildIssueBody({ kind, reason, runUrl, editionDate, degradedClaims = [] }) {
  const lines = [
    `**${kind === "failure" ? "Pipeline failure" : "Degraded publish"}** (${reason}).`,
    "",
    `- Run: ${runUrl}`,
    editionDate ? `- Edition: ${editionDate}` : null,
    ...degradedClaims.map((claim) => `- Unverified: ${claim}`),
    "",
    "Filed automatically by scripts/pipeline-alert.mjs. Wire Desk triages this and relays it to Sgt Pepper; it closes itself on recovery.",
  ];
  return lines.filter((line) => line !== null).join("\n");
}

async function gh(path, { method = "GET", body } = {}) {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const api = process.env.GITHUB_API_URL || "https://api.github.com";
  const response = await fetch(`${api}${path}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      ...(body ? { "Content-Type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok && response.status !== 422) {
    throw new Error(`${method} ${path} failed: ${response.status} ${await response.text()}`);
  }
  return response.status === 204 ? null : response.json();
}

async function main() {
  const outcome = String(process.env.PIPELINE_OUTCOME || "").toLowerCase();
  const issueMode = String(process.env.ISSUE_MODE || "daily").toLowerCase();
  const dryRun = process.env.PIPELINE_ALERT_DRY_RUN === "1";
  const repo = process.env.GITHUB_REPOSITORY;
  const runId = process.env.GITHUB_RUN_ID;
  const runUrl = `${process.env.GITHUB_SERVER_URL || "https://github.com"}/${repo}/actions/runs/${runId}`;

  if (!PIPELINE_ALERTS_ENABLED && !dryRun) {
    console.log("pipeline-alert: disabled (offseason or PIPELINE_ALERTS=0); logging only.");
    console.log(`pipeline-alert: outcome=${outcome} mode=${issueMode}`);
    return;
  }
  if (!dryRun && (!repo || !(process.env.GITHUB_TOKEN || process.env.GH_TOKEN))) {
    console.log("pipeline-alert: no GITHUB_REPOSITORY or token; logging only.");
    return;
  }

  let priorConclusions = [];
  let openIssues = [];
  if (!dryRun) {
    const runs = await gh(`/repos/${repo}/actions/workflows/${WORKFLOW_FILE}/runs?branch=main&status=completed&per_page=15`);
    priorConclusions = (runs?.workflow_runs ?? [])
      .filter((run) => String(run.id) !== String(runId))
      .map((run) => run.conclusion);
    openIssues = await gh(`/repos/${repo}/issues?state=open&labels=${ALERT_LABEL}&per_page=50`) ?? [];
  }
  const openByKind = Object.fromEntries(
    Object.entries(ISSUE_TITLES)
      .map(([kind, title]) => [kind, openIssues.find((issue) => issue.title === title)])
      .filter(([, issue]) => issue),
  );
  const degradedClaims = outcome === "success" ? readDegradedClaims() : [];
  let editionDate = null;
  try { editionDate = JSON.parse(readFileSync("./phillies-wire-data.json", "utf8"))?.meta?.date ?? null; } catch { /* no payload */ }

  const actions = decideAlerts({ outcome, priorConclusions, degradedClaims, issueMode, openKinds: Object.keys(openByKind) });
  for (const step of actions) {
    const body = buildIssueBody({ kind: step.kind, reason: step.reason, runUrl, editionDate, degradedClaims });
    console.log(`pipeline-alert: ${step.action} ${step.kind} (${step.reason})`);
    if (dryRun || step.action === "log") continue;
    const issue = openByKind[step.kind];
    if (step.action === "open") {
      await gh(`/repos/${repo}/labels`, { method: "POST", body: { name: ALERT_LABEL, color: "d73a4a", description: "Opened by the Phillies Wire pipeline alert" } });
      await gh(`/repos/${repo}/issues`, { method: "POST", body: { title: ISSUE_TITLES[step.kind], body, labels: [ALERT_LABEL] } });
    } else if (step.action === "comment" && issue) {
      if (step.kind === "degraded" && editionDate) {
        const comments = await gh(`/repos/${repo}/issues/${issue.number}/comments?per_page=100`) ?? [];
        if (comments.some((comment) => comment.body?.includes(`- Edition: ${editionDate}`))) continue;
      }
      await gh(`/repos/${repo}/issues/${issue.number}/comments`, { method: "POST", body: { body } });
    } else if (step.action === "close" && issue) {
      await gh(`/repos/${repo}/issues/${issue.number}/comments`, { method: "POST", body: { body: `Recovered: ${step.reason}. ${runUrl}` } });
      await gh(`/repos/${repo}/issues/${issue.number}`, { method: "PATCH", body: { state: "closed", state_reason: "completed" } });
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    // An alert problem must never turn a good publish red.
    console.log(`::warning::pipeline-alert failed: ${error.message}`);
  });
}

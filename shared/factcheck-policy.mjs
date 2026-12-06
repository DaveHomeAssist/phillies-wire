// Fact-check degrade policy (2027 prep, Dec 2026).
//
// 2026 lesson (incidents I-1, I-9, pattern "one gate blocks the whole site"):
// any fact-check error stopped the deploy, so readers saw an older page with no
// stale label for up to 72 hours. Racy record/standings disagreements (a game
// just went final and one MLB endpoint updated before the other) now publish
// with the claim marked unverified on the accuracy page, and the pipeline
// alert counts consecutive degraded runs. Real breakage still blocks:
// pipeline-integrity findings (token leaks, missing data), impossible records,
// recap errors and stale edition dates.

export const DEGRADED_TITLE_PREFIX = "Degraded (published as unverified): ";

// Finding ids that may degrade instead of block.
export const DEGRADABLE_FINDING_PATTERNS = [
  /^record-standings-mismatch$/,
  /^record-streak-mismatch$/,
  /^record-division-rank-mismatch$/,
  /^standings-record-/,
  /^standings-gb-/,
];

export function isDegradableFinding(finding) {
  const id = String(finding?.id ?? "");
  return DEGRADABLE_FINDING_PATTERNS.some((pattern) => pattern.test(id));
}

// Moves degradable findings from `errors` to `unverified` (non-blocking, still
// listed on the accuracy page). Returns the ids that were degraded. A no-op
// when disabled, which is the offseason default.
export function applyDegradePolicy(findings, { enabled = false } = {}) {
  if (!enabled || !findings || !Array.isArray(findings.errors)) return [];
  const degraded = [];
  const kept = [];
  for (const finding of findings.errors) {
    if (isDegradableFinding(finding)) {
      degraded.push(finding.id);
      findings.unverified = findings.unverified ?? [];
      findings.unverified.push({
        ...finding,
        degraded: true,
        title: `${DEGRADED_TITLE_PREFIX}${finding.title}`,
      });
    } else {
      kept.push(finding);
    }
  }
  findings.errors = kept;
  return degraded;
}

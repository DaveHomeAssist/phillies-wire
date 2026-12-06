// 2027 prep: replay tests for the 2026 failures that broke publishing.
//   I-1  Sep 29 Wild Card: the postseason series record (0-1) became the team
//        record and the fact-check blocked every deploy for 72 hours.
//   I-2  33 game-day editions never finalized: "Completed Early" (Aug 2) was
//        not a final, and games past midnight ET rolled into the next edition.
//   I-9  Racy standings disagreements blocked the whole site.
// Fixtures in test/fixtures/replay-2026 are recorded MLB Stats API responses.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

import { normalizeGameContext } from "../crawl.mjs";
import { deriveMode, getEditionDate, isFinalGame, offsetIsoDate } from "../crawl/format.mjs";
import {
  applyRegularSeasonRecord,
  impossibleRecordReason,
  isPostseasonGame,
  isRegularSeasonGame,
  seriesRecordFromGame,
  teamRecordFromGame,
} from "../crawl/season-rules.mjs";
import { applyDegradePolicy, DEGRADED_TITLE_PREFIX, isDegradableFinding } from "../shared/factcheck-policy.mjs";
import { buildAccuracyReport } from "../factcheck.mjs";
import * as config from "../config.mjs";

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

const replay = (date) => JSON.parse(readFileSync(new URL(`./fixtures/replay-2026/schedule-${date}.json`, import.meta.url), "utf8"));
const firstGame = (date) => replay(date).dates[0].games[0];
const STANDINGS_2026_FINAL = [
  { team: "PHI", abbr: "PHI", is_phi: true, wins: 88, losses: 74, gb: "—", streak: "W1", division_rank: 2 },
];

// Mirrors the record steps in crawl.mjs buildLivePayload.
function crawlRecord(game, standingsRows, fallback = { wins: 0, losses: 0 }) {
  const { philliesSide } = normalizeGameContext(game);
  let record = { ...fallback, ...teamRecordFromGame(game, philliesSide, fallback) };
  record = applyRegularSeasonRecord(record, standingsRows, game);
  return { record, series: seriesRecordFromGame(game, philliesSide) };
}

// ---- I-1: record on a postseason game ----

test("Sep 29 Wild Card replay: team record is 88-74, not the 0-1 series record", () => {
  const game = firstGame("2026-09-29");
  assert.equal(game.gameType, "F");
  assert.equal(isPostseasonGame(game), true);
  const { record, series } = crawlRecord(game, STANDINGS_2026_FINAL);
  assert.deepEqual([record.wins, record.losses], [88, 74]);
  assert.deepEqual([series.wins, series.losses, series.game_type], [0, 1, "F"]);
  assert.equal(series.description, "NL Wild Card Series");
});

test("Sep 30 Wild Card replay (series 1-1) keeps the regular-season record", () => {
  const { record, series } = crawlRecord(firstGame("2026-09-30"), STANDINGS_2026_FINAL);
  assert.deepEqual([record.wins, record.losses], [88, 74]);
  assert.deepEqual([series.wins, series.losses], [1, 1]);
});

test("postseason game with no standings keeps the fallback, never the series record", () => {
  const { record } = crawlRecord(firstGame("2026-09-29"), [], { wins: 88, losses: 74 });
  assert.deepEqual([record.wins, record.losses], [88, 74]);
});

test("regular-season game still takes leagueRecord (the freshest W-L)", () => {
  const game = firstGame("2026-08-02");
  assert.equal(isRegularSeasonGame(game), true);
  const { record, series } = crawlRecord(game, STANDINGS_2026_FINAL);
  assert.deepEqual([record.wins, record.losses], [59, 53]);
  assert.equal(series, null);
});

test("spring training leagueRecord (gameType S) is never the team record", () => {
  const spring = { ...firstGame("2026-08-02"), gameType: "S" };
  const { record } = crawlRecord(spring, [{ abbr: "PHI", is_phi: true, wins: 0, losses: 0 }]);
  assert.deepEqual([record.wins, record.losses], [0, 0]);
});

test("impossible records are flagged; real ones are not", () => {
  assert.equal(impossibleRecordReason({ wins: 88, losses: 74 }), null);
  assert.equal(impossibleRecordReason({ wins: 0, losses: 1 }), null);
  assert.match(impossibleRecordReason({ wins: 100, losses: 70 }), /more than 162/);
  assert.match(impossibleRecordReason({ wins: -1, losses: 3 }), /non-negative/);
  assert.equal(impossibleRecordReason(null), null);
});

// ---- I-2: finalization ----

test("Aug 2 replay: Completed Early is a final", () => {
  const game = firstGame("2026-08-02");
  assert.equal(game.status.detailedState, "Completed Early");
  assert.equal(isFinalGame(game), true);
  assert.equal(deriveMode(game), "final");
  // Even if a feed briefly reports it as Live.
  assert.equal(deriveMode({ status: { ...game.status, abstractGameState: "Live" } }), "final");
});

test("final states: Final, Game Over, Final: Tied yes; postponed, suspended, live no", () => {
  const s = (detailedState, extra = {}) => ({ status: { detailedState, ...extra } });
  assert.equal(isFinalGame(s("Final")), true);
  assert.equal(isFinalGame(s("Game Over")), true);
  assert.equal(isFinalGame(s("Final: Tied")), true);
  assert.equal(isFinalGame(s("Completed Early: Rain")), true);
  assert.equal(isFinalGame(s("Postponed", { abstractGameState: "Final", codedGameState: "D" })), false);
  assert.equal(isFinalGame(s("Suspended: Rain", { codedGameState: "U" })), false);
  assert.equal(isFinalGame(s("In Progress")), false);
  assert.equal(isFinalGame(s("")), false);
  assert.equal(isFinalGame(null), false);
});

test("West Coast game past midnight ET stays in its own edition until 5 AM ET", () => {
  // 2026-05-29 at LAD, first pitch 10:15 PM ET; still running at 1:30 AM ET.
  assert.equal(getEditionDate(new Date("2026-05-30T05:30:00Z"), 5), "2026-05-29");
  assert.equal(getEditionDate(new Date("2026-05-30T08:59:00Z"), 5), "2026-05-29");
  // 5 AM ET onward is the new day (the 9 AM daily edition is unaffected).
  assert.equal(getEditionDate(new Date("2026-05-30T09:00:00Z"), 5), "2026-05-30");
  assert.equal(getEditionDate(new Date("2026-05-30T13:00:00Z"), 5), "2026-05-30");
});

test("edition rollover respects EST in spring and the Mar 14 DST change", () => {
  // Feb 20 2027, 3:00 AM EST (08:00Z) -> still the Feb 19 opener's edition.
  assert.equal(getEditionDate(new Date("2027-02-20T08:00:00Z"), 5), "2027-02-19");
  assert.equal(getEditionDate(new Date("2027-02-20T10:00:00Z"), 5), "2027-02-20");
  // Mar 14 2027 is the DST day: 4:30 AM EDT (08:30Z) is before 5 AM ET.
  assert.equal(getEditionDate(new Date("2027-03-14T08:30:00Z"), 5), "2027-03-13");
  assert.equal(getEditionDate(new Date("2027-03-14T09:30:00Z"), 5), "2027-03-14");
  // Rollover 0 is the plain ET calendar date (offseason behaviour).
  assert.equal(getEditionDate(new Date("2026-05-30T05:30:00Z"), 0), "2026-05-30");
  assert.equal(offsetIsoDate("2027-03-01", -1), "2027-02-28");
});

// ---- I-1 / I-9: degrade instead of blocking the whole site ----

function sampleFindings() {
  return {
    accurate: [],
    errors: [
      { id: "record-standings-mismatch", title: "Header record does not match NL East standings row", detail: "Header: 0-1. Standings: 88-74." },
      { id: "standings-record-ATL", title: "ATL record disagrees with MLB API", detail: "race" },
      { id: "recap-score-mismatch", title: "Recap score disagrees", detail: "real" },
    ],
    stale: [],
    unverified: [],
    pipeline: [{ id: "template-token-leak", title: "1 unresolved template token(s)", detail: "x" }],
  };
}

test("degrade policy: racy record/standings findings publish as unverified", () => {
  const findings = sampleFindings();
  const degraded = applyDegradePolicy(findings, { enabled: true });
  assert.deepEqual(degraded, ["record-standings-mismatch", "standings-record-ATL"]);
  assert.deepEqual(findings.errors.map((f) => f.id), ["recap-score-mismatch"]);
  assert.equal(findings.pipeline.length, 1, "pipeline integrity still blocks");
  assert.equal(findings.unverified.length, 2);
  assert.ok(findings.unverified.every((f) => f.degraded && f.title.startsWith(DEGRADED_TITLE_PREFIX)));
  assert.equal(isDegradableFinding({ id: "record-impossible" }), false);
  assert.equal(isDegradableFinding({ id: "edition-date-stale" }), false);
});

test("degrade policy is a no-op when disabled (the offseason default)", () => {
  const findings = sampleFindings();
  assert.deepEqual(applyDegradePolicy(findings, { enabled: false }), []);
  assert.equal(findings.errors.length, 3);
  assert.equal(findings.unverified.length, 0);
});

test("degraded findings leave the accuracy report with zero inaccurate claims", () => {
  const fixture = JSON.parse(readFileSync(new URL("../phillies-wire-schema.json", import.meta.url), "utf8"));
  const findings = sampleFindings();
  findings.errors = findings.errors.filter((f) => f.id !== "recap-score-mismatch");
  findings.pipeline = [];
  const before = buildAccuracyReport({ data: fixture, findings: structuredClone(findings) });
  assert.ok(before.summary.inaccurate >= 2, "without degrade the report blocks verify");
  applyDegradePolicy(findings, { enabled: true });
  const after = buildAccuracyReport({ data: fixture, findings });
  assert.equal(after.summary.inaccurate, 0);
  assert.ok(after.summary.unverifiable >= 2);
});

// ---- Season config ----

test("the 2027 rules are off in the offseason and on in season", () => {
  if (process.env.EDITION_ROLLOVER || process.env.FACTCHECK_DEGRADE) return; // explicit override run
  assert.equal(config.EDITION_ROLLOVER_ENABLED, !config.IS_OFFSEASON);
  assert.equal(config.FACTCHECK_DEGRADE_ENABLED, !config.IS_OFFSEASON);
  assert.equal(config.IS_KNOWN_SEASON_PHASE, true, `unknown SEASON_PHASE ${config.SEASON_PHASE}`);
});

test("spring phase switches the 2027 rules on", () => {
  const out = spawnSync(process.execPath, ["--input-type=module", "-e",
    "const c = await import('./config.mjs'); console.log(JSON.stringify([c.IS_OFFSEASON, c.EDITION_ROLLOVER_ENABLED, c.FACTCHECK_DEGRADE_ENABLED, c.IS_KNOWN_SEASON_PHASE]))"],
  { cwd: new URL("..", import.meta.url), env: { ...process.env, SEASON_PHASE: "spring", EDITION_ROLLOVER: "", FACTCHECK_DEGRADE: "" }, encoding: "utf8" });
  assert.equal(out.status, 0, out.stderr);
  assert.deepEqual(JSON.parse(out.stdout), [false, true, true, true]);
});

test("2027 calendar matches the MLB schedule checked Dec 6 2026", () => {
  const s = config.SEASON_2027;
  assert.equal(config.UPCOMING_SEASON, 2027);
  assert.deepEqual([s.spring_opener.date, s.spring_opener.opponent, s.spring_opener.home], ["2027-02-19", "DET", false]);
  assert.deepEqual([s.opening_day.date, s.opening_day.opponent, s.opening_day.home], ["2027-03-25", "WSH", false]);
  assert.equal(s.regular_finale.date, "2027-09-26");
  assert.equal(s.proposed_flip_date, "2027-02-15");
  assert.ok(s.proposed_flip_date < s.spring_opener.date);
});

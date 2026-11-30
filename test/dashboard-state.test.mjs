// Dashboard Command Center: the record comes from the canonical schedule's
// league record (never archive headlines), and the next-game card never
// shows a game dated in the past.
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";

import { easternDate, pickUpcomingGame, recordFromSchedule } from "../shared/dashboard-state.mjs";
import { findCurrentOrNextGame } from "../shared/phillies-schedule.mjs";

function game(date, phi, opp, record, abstract = "Final") {
  return {
    game_pk: Number(date.replace(/-/g, "")),
    official_date: date,
    game_date: `${date}T18:00:00Z`,
    status: { abstract },
    phillies: { score: phi, league_record: record },
    opponent: { score: opp, abbr: "TB" },
  };
}

test("record uses the last final's official league record and streak", () => {
  const rec = recordFromSchedule({
    season: 2026,
    games: [
      game("2026-09-25", 1, 2, { wins: 86, losses: 74 }),
      game("2026-09-26", 5, 4, { wins: 87, losses: 74 }),
      game("2026-09-27", 7, 3, { wins: 88, losses: 74 }),
    ],
  });
  assert.equal(rec.wins, 88);
  assert.equal(rec.losses, 74);
  assert.equal(rec.streak, "W2");
  assert.equal(rec.complete, true);
  assert.deepEqual(rec.last10.map((g) => g.result), ["W", "W", "L"]);
});

test("record is hidden (null) when no trustworthy source exists", () => {
  assert.equal(recordFromSchedule(null), null);
  assert.equal(recordFromSchedule({ games: [] }), null);
  assert.equal(recordFromSchedule({ games: [game("2026-09-27", 7, 3, null)] }), null);
});

test("the published 2026 schedule yields the 88-74 final record", () => {
  const schedule = JSON.parse(readFileSync(new URL("../data/phillies-2026.json", import.meta.url), "utf8"));
  const rec = recordFromSchedule(schedule);
  assert.equal(`${rec.wins}-${rec.losses}`, "88-74");
  assert.equal(rec.complete, true);
});

test("a past game is never picked as the next game", () => {
  const now = new Date("2026-11-30T12:35:00Z");
  const stalePreview = game("2026-06-16", null, null, null, "Preview");
  assert.equal(pickUpcomingGame({ current_game: stalePreview, next_game: null }, now), null);
  assert.equal(pickUpcomingGame(null, now), null);
  const future = game("2027-03-26", null, null, null, "Preview");
  assert.equal(pickUpcomingGame({ current_game: null, next_game: future }, now), future);
  const today = game("2026-11-30", null, null, null, "Preview");
  assert.equal(pickUpcomingGame({ current_game: today, next_game: null }, now), today);
});

test("the completed 2026 schedule has no upcoming game in the offseason", () => {
  const schedule = JSON.parse(readFileSync(new URL("../data/phillies-2026.json", import.meta.url), "utf8"));
  const now = new Date("2026-11-30T12:35:00Z");
  assert.equal(pickUpcomingGame(findCurrentOrNextGame(schedule.games, now), now), null);
});

test("easternDate uses the America/New_York calendar day", () => {
  assert.equal(easternDate(new Date("2026-12-01T03:00:00Z")), "2026-11-30");
});

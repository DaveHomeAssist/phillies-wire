// Dashboard state helpers. Pure functions (no DOM, no network) so the
// Command Center's record and next-game cards can be unit tested.
//
// The record comes from the canonical season schedule
// (data/phillies-2026.json), never from archive headlines: rebuilding it from
// headlines produced a stale 67-59 because not every game has a final edition.
// The next game must never be a date in the past; in the offseason the card
// shows a plain "Offseason" state instead of an old pregame entry.

function isScoredFinal(game) {
  return (
    String(game?.status?.abstract || "").toLowerCase() === "final" &&
    Number.isFinite(game?.phillies?.score) &&
    Number.isFinite(game?.opponent?.score) &&
    game.phillies.score !== game.opponent.score
  );
}

function gameSortKey(game) {
  return String(game?.game_date ?? game?.official_date ?? "");
}

// Returns { wins, losses, streak, finals, last10, complete, source } or null
// when the schedule has no trustworthy record (the caller hides the record).
export function recordFromSchedule(schedule) {
  const games = Array.isArray(schedule?.games) ? schedule.games : [];
  const finals = games.filter(isScoredFinal).sort((a, b) => gameSortKey(a).localeCompare(gameSortKey(b)));
  if (!finals.length) return null;

  const last = finals[finals.length - 1];
  const official = last.phillies?.league_record;
  if (!Number.isFinite(official?.wins) || !Number.isFinite(official?.losses)) return null;

  const won = (g) => g.phillies.score > g.opponent.score;
  const lastKind = won(last) ? "W" : "L";
  let streak = 0;
  for (let i = finals.length - 1; i >= 0; i -= 1) {
    if ((won(finals[i]) ? "W" : "L") !== lastKind) break;
    streak += 1;
  }

  const last10 = finals.slice(-10).reverse().map((g) => ({
    date: g.official_date ?? String(g.game_date ?? "").slice(0, 10),
    result: won(g) ? "W" : "L",
    phi: g.phillies.score,
    opp: g.opponent.score,
    oppAbbr: g.opponent.abbr ?? "OPP",
  }));

  const total = games.length;
  const complete = total > 0 && games.every((g) => String(g?.status?.abstract || "").toLowerCase() === "final");

  return {
    wins: official.wins,
    losses: official.losses,
    streak: `${lastKind}${streak}`,
    finals: finals.length,
    last10,
    complete,
    season: schedule?.season ?? null,
    source: "schedule league_record",
  };
}

// YYYY-MM-DD for `now` in America/New_York (the team's calendar day).
export function easternDate(now = new Date()) {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(now);
  return parts;
}

function gameDay(game) {
  return game?.official_date ?? (game?.game_date ? easternDate(new Date(game.game_date)) : null);
}

// Accepts the { current_game, next_game } pointer from findCurrentOrNextGame
// and returns the game to show, or null. A game dated before today (ET) is
// never returned, so a stale "Preview" row cannot surface as the next game.
export function pickUpcomingGame(pointer, now = new Date()) {
  const today = easternDate(now);
  for (const game of [pointer?.current_game, pointer?.next_game]) {
    if (!game) continue;
    const day = gameDay(game);
    if (day && day >= today) return game;
  }
  return null;
}

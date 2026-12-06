// Season-shape rules for the in-season crawl (2027 prep, Dec 2026).
//
// 2026 incident I-1: crawl.mjs took the team W-L from the schedule entry's
// `leagueRecord`. On a postseason game (gameType F, D, L, W) that field is the
// *series* record (0-1 on 2026-09-29 at ATL), and in spring training (S, E) it
// is the spring record. The deterministic fact-check then compared the header
// with the regular-season standings row (88-74) and blocked every deploy for
// 72 hours. The team record is always the regular-season record; a postseason
// series record is carried separately.

export const REGULAR_SEASON = "R";
export const POSTSEASON_GAME_TYPES = new Set(["F", "D", "L", "W"]);
export const SPRING_GAME_TYPES = new Set(["S", "E"]);
export const MAX_REGULAR_SEASON_GAMES = 162;

export function gameTypeOf(game) {
  // A schedule entry without gameType has always been a regular-season game.
  return String(game?.gameType ?? REGULAR_SEASON).trim().toUpperCase() || REGULAR_SEASON;
}

export function isRegularSeasonGame(game) {
  return gameTypeOf(game) === REGULAR_SEASON;
}

export function isPostseasonGame(game) {
  return POSTSEASON_GAME_TYPES.has(gameTypeOf(game));
}

export function isSpringGame(game) {
  return SPRING_GAME_TYPES.has(gameTypeOf(game));
}

// W-L for the header from the schedule entry. Only a regular-season game's
// leagueRecord is the team record; any other game type keeps the fallback
// (standings, applied later by applyRegularSeasonRecord).
export function teamRecordFromGame(game, philliesSide, fallback = {}) {
  if (!isRegularSeasonGame(game)) {
    return { wins: fallback.wins, losses: fallback.losses };
  }
  return {
    wins: philliesSide?.leagueRecord?.wins ?? fallback.wins,
    losses: philliesSide?.leagueRecord?.losses ?? fallback.losses,
  };
}

// Postseason series record (e.g. 0-1 in the Wild Card Series), or null.
export function seriesRecordFromGame(game, philliesSide) {
  if (!isPostseasonGame(game)) return null;
  const record = philliesSide?.leagueRecord;
  if (!Number.isFinite(record?.wins) || !Number.isFinite(record?.losses)) return null;
  return {
    game_type: gameTypeOf(game),
    description: game?.seriesDescription ?? null,
    wins: record.wins,
    losses: record.losses,
  };
}

// On a non-regular-season game, the header W-L comes from the regular-season
// standings row, so it can never disagree with the standings table.
export function applyRegularSeasonRecord(record = {}, standingsRows = [], game = null) {
  if (isRegularSeasonGame(game)) return record;
  const phi = (standingsRows ?? []).find((row) => row?.is_phi || row?.abbr === "PHI" || row?.team === "PHI");
  if (!phi || !Number.isFinite(phi.wins) || !Number.isFinite(phi.losses)) return record;
  return { ...record, wins: phi.wins, losses: phi.losses };
}

// Invariant for the global gate: a header record that cannot be a
// regular-season record (negative, non-integer, or more than 162 games).
export function impossibleRecordReason(record) {
  if (!record || record.wins == null || record.losses == null) return null;
  const wins = Number(record.wins);
  const losses = Number(record.losses);
  if (!Number.isInteger(wins) || !Number.isInteger(losses) || wins < 0 || losses < 0) {
    return `W-L ${record.wins}-${record.losses} is not a pair of non-negative integers.`;
  }
  if (wins + losses > MAX_REGULAR_SEASON_GAMES) {
    return `W-L ${wins}-${losses} is more than ${MAX_REGULAR_SEASON_GAMES} games.`;
  }
  return null;
}

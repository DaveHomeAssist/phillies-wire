import { appendFileSync, existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { buildPregamePreviewContent, buildRecapPullQuote } from "./pregame-preview.js";
import {
  createFetchSoft,
  deriveIlFromTransactions,
  fetchDailyMlbData,
  fetchGameDetail,
  fetchPitcherStats,
  fetchRecentFinals,
  fetchStandings,
} from "./crawl/api/mlb.mjs";
import { fetchWeatherData } from "./crawl/api/weather.mjs";
import {
  buildBroadcastLine,
  buildFreshnessLabel,
  buildSeriesContext,
  buildWindSummary,
  deriveMode,
  deriveModeLabel,
  formatGameTime,
  formatGeneratedAtEt,
  formatMonthDay,
  formatShortDate,
  formatWeekday,
  getEditionDate,
  getIsoDate,
  getRelativeIsoDate,
  isFinalGame,
  offsetIsoDate,
  weatherCodeToText,
} from "./crawl/format.mjs";
import {
  TEAM_ID,
  SCHEMA_VERSION,
  buildWeatherUrl,
  IS_OFFSEASON,
  COMPLETED_SEASON,
  EDITION_ROLLOVER_ENABLED,
  EDITION_ROLLOVER_HOUR_ET,
} from "./config.mjs";
import { applyRegularSeasonRecord, seriesRecordFromGame, teamRecordFromGame } from "./crawl/season-rules.mjs";
import { applyOffseasonPayload, buildHotStoveItems, computeFinalRecord } from "./crawl/offseason.mjs";
// In-season the edition date rolls over at EDITION_ROLLOVER_HOUR_ET, not at
// midnight, so a late game finalizes under its own edition (incident I-2).
// Offseason keeps the plain ET calendar date.
const TODAY = EDITION_ROLLOVER_ENABLED ? getEditionDate(new Date(), EDITION_ROLLOVER_HOUR_ET) : getIsoDate();
const YESTERDAY = offsetIsoDate(TODAY, -1);
const TRANSACTION_START_DATE = TODAY;
const OUTPUT_FILE = "./phillies-wire-data.json";
const ERROR_LOG = "./crawl-error.log";
const PITCHER_OVERRIDES_PATH = "./overrides/pitchers.json";

// Static handedness overrides applied when the MLB Stats API probable-pitcher
// payload omits pitchHand.code. Without this, resolvePitcher would silently
// default to "R", which produced the Matthew Boyd = RHP bug on 2026-04-22.
let PITCHER_HANDEDNESS = null;
function loadPitcherOverrides() {
  if (PITCHER_HANDEDNESS) return PITCHER_HANDEDNESS;
  try {
    if (!existsSync(PITCHER_OVERRIDES_PATH)) {
      PITCHER_HANDEDNESS = new Map();
      return PITCHER_HANDEDNESS;
    }
    const raw = JSON.parse(readFileSync(PITCHER_OVERRIDES_PATH, "utf8"));
    const map = new Map();
    for (const [name, hand] of Object.entries(raw?.handedness ?? {})) {
      if (typeof name === "string" && (hand === "L" || hand === "R" || hand === "S")) {
        map.set(name.toLowerCase().trim(), hand);
      }
    }
    PITCHER_HANDEDNESS = map;
  } catch {
    PITCHER_HANDEDNESS = new Map();
  }
  return PITCHER_HANDEDNESS;
}

export function lookupPitcherHand(fullName) {
  if (!fullName || typeof fullName !== "string") return null;
  const map = loadPitcherOverrides();
  return map.get(fullName.toLowerCase().trim()) ?? null;
}

// Live-refresh mode: the game-window cron re-crawls every 15 min to update
// scores, inning, and hero card values. It must NOT overwrite the morning's
// Claude-enriched editorial copy (pull quotes and preview narrative) —
// enrich.mjs does not run on live refreshes, so a fresh overwrite here would
// replace good copy with the structured fallback and never regenerate it.
// When ISSUE_MODE=live, we merge live MLB updates back into the previous
// payload instead of starting from fixture.
const IS_LIVE_REFRESH = (process.env.ISSUE_MODE || "").toLowerCase() === "live";
const EDITORIAL_FIELDS_TO_PRESERVE = [
  ["sections", "preview", "content", "narrative"],
  ["sections", "preview", "content", "pull_quote"],
  ["sections", "recap", "content", "pull_quote"],
  ["sections", "game_status", "content", "giveaway"],
];

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => fail(error));
}

export {
  resolvePitcher,
  resolveSeriesLabel,
  buildPitchHandIndex,
  extractDecisions,
  extractBroadcast,
  extractBattingOrder,
  buildLineupSection,
  mergeInjuryEntries,
  normalizeLiveInjuries,
  applyStandingRecord,
  buildTbdBattingOrder,
  extractKeyPerformers,
  pickActiveGame,
  clampOverride,
  updateRecordFromStandings,
  normalizeGameContext,
  computeCrawlState,
  safeRound,
  safeFormatGameTime,
  formatScore,
  loadFixture,
  loadOverrides,
  buildHero,
  preserveEditorialFromPrevious,
  applyFreshnessGuards,
  applyStandingsCrawlState,
  reconcileRecordStreakWithLastFinal,
  reconcilePayloadStreakWithLastFinal,
  extractLastFinalFromGame,
  buildRosterPreview,
  buildInjuryPreview,
  normalizeGamePlays,
  normalizeGameLinescore,
  normalizeLiveSituation,
};

async function main() {
  const fixture = loadFixture();
  const overrides = loadOverrides(TODAY);
  const fetchSoft = createFetchSoft();
  if (IS_OFFSEASON) {
    await runOffseasonCrawl({ fixture, overrides, fetchSoft });
    return;
  }
  const [
    {
      scheduleResponse,
      nextScheduleResponse,
      rosterResponse,
      transactionResponse,
      injuryResponse: primaryInjuryResponse,
      seasonTransactionsResponse,
    },
    weatherResponse,
    lastFinal,
  ] = await Promise.all([
    fetchDailyMlbData({
      today: TODAY,
      yesterday: YESTERDAY,
      transactionStartDate: TRANSACTION_START_DATE,
      endDate: offsetIsoDate(TODAY, 4),
      teamId: TEAM_ID,
      fetchSoft,
    }),
    fetchWeatherData(fetchSoft),
    fetchRecentFinals({ teamId: TEAM_ID, today: TODAY, fetchSoft }),
  ]);

  // `/teams/{id}/injuries` 404s upstream; createFetchSoft catches it and
  // returns null. When that happens, derive the IL from the season-long
  // transaction log so the Injury Report section still reflects live state
  // instead of only the editorial fixture baseline.
  const primaryHasEntries =
    Array.isArray(primaryInjuryResponse?.injuries) && primaryInjuryResponse.injuries.length > 0;
  const injuryResponse = primaryHasEntries
    ? primaryInjuryResponse
    : deriveIlFromTransactions(seasonTransactionsResponse);

  const nextGames = collectUpcomingGames(nextScheduleResponse, TEAM_ID);
  const game = scheduleResponse ? pickActiveGame(scheduleResponse?.dates?.[0]?.games ?? []) : null;

  if (!game) {
    const offDay = buildOffDayPayload(fixture, nextGames, overrides, {
      scheduleResponse,
      nextScheduleResponse,
      rosterResponse,
      transactionResponse,
      injuryResponse,
      weatherResponse,
    });
    if (lastFinal) {
      offDay.meta.last_final = lastFinal;
      reconcilePayloadStreakWithLastFinal(offDay, lastFinal);
    }
    validateCrawlPayload(offDay);
    writePayload(offDay);
    console.log(`No game scheduled for ${TODAY}. Off-day payload written.`);
    return;
  }

  // Fetch boxscore (for batting order, stats) AND feed/live (for full
  // person records including batSide). The boxscore's person object is
  // thinned to {id, fullName, link} — batSide lives in feed/live only.
  const { boxscore, gameFeed } = await fetchGameDetail(game.gamePk);

  // Weather is prefetched for the home park. Rebuild the forecast from the
  // actual game venue's coordinates (hydrated on the schedule) so road games
  // show the host city's weather, not Philadelphia's. Falls back to the home
  // forecast when coordinates are unavailable or the venue fetch fails.
  const venueCoords = game?.venue?.location?.defaultCoordinates;
  const gameWeatherResponse =
    venueCoords?.latitude != null && venueCoords?.longitude != null
      ? (await fetchWeatherData(fetchSoft, buildWeatherUrl(venueCoords.latitude, venueCoords.longitude))) ?? weatherResponse
      : weatherResponse;

  const data = await buildLivePayload({
    fixture,
    overrides,
    game,
    boxscore,
    gameFeed,
    nextGames,
    nextScheduleResponse,
    rosterResponse,
    transactionResponse,
    injuryResponse,
    weatherResponse: gameWeatherResponse,
  });
  const resolvedLastFinal = extractLastFinalFromGame(game) ?? lastFinal;
  if (resolvedLastFinal) {
    data.meta.last_final = resolvedLastFinal;
    reconcilePayloadStreakWithLastFinal(data, resolvedLastFinal);
  }

  const finalData = IS_LIVE_REFRESH ? preserveEditorialFromPrevious(data) : data;
  validateCrawlPayload(finalData);
  writePayload(finalData);
  console.log(
    IS_LIVE_REFRESH
      ? "phillies-wire-data.json refreshed (editorial preserved)"
      : "phillies-wire-data.json written",
  );
}

// Offseason crawl: no game, boxscore, feed/live, weather, or recent-finals
// fetches. Only the daily MLB bundle runs (schedule + a two-week transaction
// window for hot-stove items), and the final record comes from the canonical
// season schedule on disk.
async function runOffseasonCrawl({ fixture, overrides, fetchSoft }) {
  // Declared inside the function: main() runs at module load, before any
  // later top-level const would be initialized.
  const OFFSEASON_SCHEDULE_PATH = `./data/phillies-${COMPLETED_SEASON}.json`;
  const HOT_STOVE_LOOKBACK_DAYS = 14;
  const {
    scheduleResponse,
    nextScheduleResponse,
    rosterResponse,
    transactionResponse,
  } = await fetchDailyMlbData({
    today: TODAY,
    yesterday: YESTERDAY,
    transactionStartDate: getRelativeIsoDate(-HOT_STOVE_LOOKBACK_DAYS),
    endDate: getRelativeIsoDate(4),
    teamId: TEAM_ID,
    fetchSoft,
  });

  const schedule = existsSync(OFFSEASON_SCHEDULE_PATH)
    ? JSON.parse(readFileSync(OFFSEASON_SCHEDULE_PATH, "utf8"))
    : null;
  const finalRecord = computeFinalRecord(schedule);
  if (!finalRecord) {
    throw new Error(`Offseason crawl could not compute a final record from ${OFFSEASON_SCHEDULE_PATH}.`);
  }

  const data = buildOffDayPayload(fixture, [], overrides, {
    scheduleResponse,
    nextScheduleResponse,
    rosterResponse,
    transactionResponse,
    // Weather is intentionally not fetched in the offseason; mark it present
    // so computeCrawlState does not flag the run as degraded for it.
    weatherResponse: {},
    // The injuries endpoint 404s upstream and the IL is not shown in the
    // offseason, so it is not counted toward crawl health here.
  });
  applyOffseasonPayload(data, {
    season: COMPLETED_SEASON,
    finalRecord,
    hotStoveItems: buildHotStoveItems(transactionResponse),
  });
  data.meta.last_final = finalRecord.last_final;
  applyOverrides(data, overrides);
  validateCrawlPayload(data);
  writePayload(data);
  console.log(
    `Offseason payload written: ${COMPLETED_SEASON} final ${finalRecord.wins}-${finalRecord.losses} (${finalRecord.source}).`,
  );
}

function preserveEditorialFromPrevious(freshData) {
  if (!existsSync(OUTPUT_FILE)) return freshData;
  let previous;
  try {
    previous = JSON.parse(readFileSync(OUTPUT_FILE, "utf8"));
  } catch {
    return freshData;
  }
  // Only preserve editorial if the previous payload is from the same ET day.
  // If date rolled over (midnight ET), treat as a fresh crawl.
  if (!previous?.meta?.date || previous.meta.date !== freshData.meta.date) {
    return freshData;
  }
  for (const path of EDITORIAL_FIELDS_TO_PRESERVE) {
    if (path[0] === "sections" && path[1] === "preview" && freshData.meta?.status?.mode !== "pregame") {
      continue;
    }
    const previousValue = getPath(previous, path);
    const freshParent = getPath(freshData, path.slice(0, -1));
    if (freshParent && previousValue !== undefined && previousValue !== null && previousValue !== "") {
      setPath(freshData, path, previousValue);
    }
  }
  return freshData;
}

function getPath(obj, path) {
  return path.reduce((cur, key) => (cur == null ? cur : cur[key]), obj);
}

function setPath(obj, path, value) {
  const last = path[path.length - 1];
  const parent = path.slice(0, -1).reduce((cur, key) => {
    if (cur[key] == null || typeof cur[key] !== "object") cur[key] = {};
    return cur[key];
  }, obj);
  parent[last] = value;
}

async function buildLivePayload(context) {
  const {
    fixture,
    overrides,
    game,
    boxscore,
    gameFeed,
    nextGames,
    nextScheduleResponse,
    rosterResponse,
    transactionResponse,
    injuryResponse,
    weatherResponse,
  } = context;

  // Build a player-id -> batSide.code map once. Used by extractBattingOrder
  // because the boxscore endpoint thins person to {id, fullName, link} and
  // does NOT carry batSide. feed/live is the canonical source.
  const handednessByPlayerId = buildHandednessIndex(gameFeed);
  const pitchHandByPlayerId = buildPitchHandIndex(gameFeed);

  const data = cloneJson(fixture);
  const gameContext = normalizeGameContext(game);
  const { homeEntry, awayEntry, homeTeam, awayTeam, philliesAreHome, philliesSide, opponentSide } = gameContext;
  const weather = weatherResponse?.current ?? {};
  const mode = deriveMode(game);

  data.meta.schema_version = fixture.meta.schema_version ?? SCHEMA_VERSION;
  data.meta.date = TODAY;
  data.meta.generated_at = new Date().toISOString();
  data.meta.off_day = false;
  data.meta.show_sections = true;
  // Only a regular-season game's leagueRecord is the team record. On a
  // postseason game it is the series record (incident I-1) and in spring the
  // spring record; those keep the fallback until the standings row is applied
  // below, and a postseason series record is carried separately.
  data.record = {
    ...data.record,
    ...teamRecordFromGame(game, philliesSide, data.record),
  };
  const seriesRecord = seriesRecordFromGame(game, philliesSide);
  if (seriesRecord) {
    data.meta.series_record = seriesRecord;
  }

  data.meta.status = {
    ...fixture.meta.status,
    mode,
    mode_label: deriveModeLabel(game),
    crawl_state: computeCrawlState({
      scheduleResponse: true,
      nextScheduleResponse,
      rosterResponse,
      transactionResponse,
      injuryResponse,
      weatherResponse,
    }),
    enrich_state: "skipped",
    enrich_label: buildPublicEditionLabel(mode),
    generated_at_et: formatGeneratedAtEt(data.meta.generated_at),
    source_notes: buildSourceNotes(transactionResponse, fixture, overrides),
  };

  data.sections.game_status.preview = buildGameStatusPreview(data.meta.status.mode);
  data.sections.recap.show = false;
  data.sections.recap.chip_label = "";
  data.sections.recap.chip_tone = "";

  const philliesPitcher = resolvePitcher(philliesSide, fixture, "phi", pitchHandByPlayerId);
  const opponentPitcher = resolvePitcher(opponentSide, fixture, "opp", pitchHandByPlayerId);
  const homePitcher = philliesAreHome ? philliesPitcher : opponentPitcher;
  const awayPitcher = philliesAreHome ? opponentPitcher : philliesPitcher;

  // Tale of the Tape: season ERA / W-L / WHIP for both starters, fetched by
  // probable-pitcher id. Each missing stat renders as an em dash, and the
  // whole block is omitted when either starter is still TBD so the hero
  // never shows a half-empty matchup.
  const phiPitcherId = philliesSide?.probablePitcher?.id ?? philliesSide?.probablePitcher?.personId ?? null;
  const oppPitcherId = opponentSide?.probablePitcher?.id ?? opponentSide?.probablePitcher?.personId ?? null;
  const starterStats = await fetchPitcherStats([phiPitcherId, oppPitcherId].filter(Boolean));
  const toTapeStats = (stats) => ({
    era: stats?.era || "—",
    record: stats?.wins != null ? `${stats.wins}-${stats.losses}` : "—",
    whip: stats?.whip || "—",
  });
  const phiTape = {
    team: philliesSide.team.abbreviation,
    name: philliesPitcher.name,
    hand: philliesPitcher.hand,
    ...toTapeStats(phiPitcherId ? starterStats.get(phiPitcherId) : null),
  };
  const oppTape = {
    team: opponentSide.team.abbreviation,
    name: opponentPitcher.name,
    hand: opponentPitcher.hand,
    ...toTapeStats(oppPitcherId ? starterStats.get(oppPitcherId) : null),
  };
  const matchupTape =
    philliesPitcher.name !== "TBD" && opponentPitcher.name !== "TBD"
      ? { home: philliesAreHome ? phiTape : oppTape, away: philliesAreHome ? oppTape : phiTape }
      : null;

  data.sections.game_status.content = {
    ...data.sections.game_status.content,
    matchup: buildMatchupTitle(game, awayTeam, homeTeam),
    first_pitch: safeFormatGameTime(game.gameDate),
    venue: buildVenueLabel(game, homeTeam),
    starters: {
      home: homePitcher,
      away: awayPitcher,
      phi: philliesPitcher,
      opp: opponentPitcher,
    },
    series: {
      ...data.sections.game_status.content.series,
      label: resolveSeriesLabel(game, fixture.sections.game_status.content.series.label),
    },
    broadcast: {
      ...data.sections.game_status.content.broadcast,
      // This is a Phillies newsletter: pick the broadcast feed on the
      // Phillies' side of the game (home feed when home, away feed when on
      // the road), not the opponent's home-side feed.
      tv: extractBroadcast(game, "TV", philliesAreHome ? "home" : "away") ?? "TV TBD",
      stream: fixture.sections.game_status.content.broadcast.stream,
      radio: extractBroadcast(game, "RADIO", philliesAreHome ? "home" : "away") ?? "Radio TBD",
    },
    weather: {
      temp_f: safeRound(weather.temperature_2m, fixture.sections.game_status.content.weather.temp_f, 72),
      condition: weatherCodeToText(weather.weather_code) ?? fixture.sections.game_status.content.weather.condition,
      wind: buildWindSummary(weather),
      gusts_mph: safeRound(weather.wind_gusts_10m, fixture.sections.game_status.content.weather.gusts_mph, 0),
    },
    giveaway: fixture.sections.game_status.content.giveaway,
    // Transit block is Citizens Bank Park / SEPTA specific, so it is only
    // valid for home games. Clear it on the road instead of leaving the
    // Philadelphia directions in the JSON contract (the template already
    // gates the row on venue_is_home).
    transit: philliesAreHome ? fixture.sections.game_status.content.transit : "",
    venue_is_home: philliesAreHome,
    matchup_tape: matchupTape,
    linescore: normalizeGameLinescore(gameFeed, game),
    plays: normalizeGamePlays(gameFeed, {
      gamePk: game.gamePk,
      homeTeam,
      awayTeam,
      philliesAreHome,
    }),
    ...(mode === "live" ? { situation: normalizeLiveSituation(gameFeed) } : {}),
  };

  data.sections.lineup = buildLineupSection({
    fixture,
    boxscore,
    handednessByPlayerId,
    philliesAreHome,
    homeTeam,
    awayTeam,
    starters: data.sections.game_status.content.starters,
    firstPitch: data.sections.game_status.content.first_pitch,
    opponentAbbr: opponentSide.team.abbreviation,
  });

  const pregamePreview = buildPregamePreviewContent({
    matchup: data.sections.game_status.content.matchup,
    firstPitch: data.sections.game_status.content.first_pitch,
    venue: data.sections.game_status.content.venue,
    seriesLabel: data.sections.game_status.content.series.label,
    starters: data.sections.game_status.content.starters,
  });
  data.sections.preview.preview = pregamePreview.preview;
  data.sections.preview.content.narrative = pregamePreview.content.narrative;
  data.sections.preview.content.pull_quote = pregamePreview.content.pull_quote;

  if (isFinalGame(game)) {
    data.sections.recap.show = true;
    data.sections.recap.preview = buildRecapPreview(game, boxscore, fixture.sections.recap.preview);
    data.sections.recap.title = `${safeFormatWeekday(game.gameDate)} Recap`;
    data.sections.recap.content.date = data.meta.date;
    data.sections.recap.content.result = {
      home_score: homeEntry.score,
      away_score: awayEntry.score,
      winner: pickWinnerAbbr(homeEntry, awayEntry),
      summary_line: buildRecapSummaryLine(game, TEAM_ID),
    };
    data.sections.recap.content.key_performers = extractKeyPerformers(boxscore, fixture.sections.recap.content.key_performers);
    data.sections.recap.content.decisions = extractDecisions(boxscore, game);
    data.sections.recap.content.pull_quote = buildRecapPullQuote({
      summaryLine: data.sections.recap.content.result.summary_line,
      venue: data.sections.game_status.content.venue,
      seriesLabel: data.sections.game_status.content.series.label,
    });
    data.sections.recap.chip_label = "Final";
    data.sections.recap.chip_tone = "final";
  }
  // recap.show (set false earlier in the flow) gates visibility in the
  // template via {{#if sections.recap.show}}. Don't delete the section —
  // validateCrawlPayload requires sections.recap to be present, and the
  // template's #if already hides the row on non-final editions.

  const [rotation, standings] = await Promise.all([
    buildRotation(nextGames, fixture.sections.roster.content.rotation),
    fetchStandings(),
  ]);
  const standingsRows = standings ?? [];
  applyStandingsCrawlState(data.meta.status, standingsRows);
  data.record = updateRecordFromStandings(data.record, standingsRows);
  data.record = applyRegularSeasonRecord(data.record, standingsRows, game);

  data.meta.game_pk = game.gamePk;
  data.meta.first_pitch_iso = game.gameDate;

  const fallbackGeneratedAt = fixture.meta.generated_at ?? data.meta.generated_at;
  data.sections.roster.content.rotation = rotation;
  data.sections.roster.content.as_of_label = buildFreshnessLabel("As of", data.meta.generated_at);
  data.sections.roster.content.highlights = buildRosterHighlights(rosterResponse, transactionResponse, fixture.sections.roster.content.highlights);
  data.sections.roster.preview = buildRosterPreview(data.sections.roster.content.highlights, transactionResponse, rosterResponse);
  // The section is "Roster & Lineup", so the chip must not claim "Confirmed"
  // while the lineup is still pending — that contradicts the lineup body. Only
  // say "Confirmed" once lineups have actually been announced.
  const rosterConfirmed = Boolean(rosterResponse?.roster);
  const lineupAnnounced = data.sections.lineup?.content?.announced === true;
  data.sections.roster.chip_label = !rosterConfirmed
    ? "Fallback"
    : lineupAnnounced
      ? "Confirmed"
      : "Lineup Pending";
  data.sections.roster.chip_tone = !rosterConfirmed
    ? "fallback"
    : lineupAnnounced
      ? "confirmed"
      : "pending";
  data.sections.injury_report.content.il_entries = mergeInjuryEntries(
    fixture.sections.injury_report.content.il_entries,
    injuryResponse,
    transactionResponse,
    data.meta.generated_at,
    fallbackGeneratedAt,
  );
  data.sections.injury_report.preview = buildInjuryPreview(data.sections.injury_report.content.il_entries);
  const hasLiveInjuryFeed = Array.isArray(injuryResponse?.injuries)
    || Array.isArray(injuryResponse?.roster)
    || hasTransactionInjuryData(transactionResponse);
  data.sections.injury_report.content.footer_note = buildInjuryFooterNote(
    data.sections.injury_report.content.il_entries,
    hasLiveInjuryFeed,
  );
  data.sections.injury_report.chip_label = hasLiveInjuryFeed ? "Live" : "Fallback";
  data.sections.injury_report.chip_tone = hasLiveInjuryFeed ? "live" : "fallback";
  data.sections.farm_system.chip_label = "Editorial";
  data.sections.farm_system.chip_tone = "editorial";
  data.sections.farm_system.content.last_confirmed_label = buildFreshnessLabel(
    "Last confirmed",
    data.sections.farm_system.content.last_confirmed ?? fallbackGeneratedAt,
  );
  data.sections.standings = {
    title: "NL East Standings",
    preview: buildStandingsPreview(standingsRows),
    content: { teams: standingsRows },
  };
  if (data.meta.status.crawl_state === "degraded") {
    markCrawlDegraded(data.meta.status);
  }
  data.sections.preview.content.up_next = buildUpNext(nextGames, fixture.sections.preview.content.up_next);
  applyFreshnessGuards(data);

  if (nextGames.length > 1) {
    const nextGame = nextGames[1];
    // Same-day doubleheader: nextGames[1] shares its ISO date with the active
    // game. Don't call it "Tomorrow"; readers will be confused, especially
    // when the date label says "today's date".
    const nextIsoDate = String(nextGame.gameDate ?? "").slice(0, 10);
    const sameDayDoubleheader = nextIsoDate === TODAY;
    data.next_game = {
      ...data.next_game,
      label: sameDayDoubleheader ? "Game 2 Today" : "Tomorrow",
      matchup: buildNextGameMatchup(nextGame),
      date: nextGame.dateLabel,
      time: nextGame.timeLabel,
      broadcast: nextGame.broadcast ?? fixture.next_game.broadcast,
      venue: nextGame.venue,
    };
  } else if (nextGames.length) {
    const nextGame = nextGames[0];
    data.next_game = {
      ...data.next_game,
      label: "Next Game",
      matchup: buildNextGameMatchup(nextGame),
      date: nextGame.dateLabel,
      time: nextGame.timeLabel,
      broadcast: nextGame.broadcast ?? fixture.next_game.broadcast,
      venue: nextGame.venue,
    };
  }

  data.ticker = buildTicker(data, transactionResponse, weather);

  const overrideHero = overrides?.hero ? cloneJson(overrides.hero) : null;
  applyOverrides(data, stripHeroOverride(overrides));
  data.hero = buildHero(data, game);
  if (overrideHero) {
    data.hero = deepMerge(data.hero, overrideHero);
  }

  return data;
}

function buildPublicEditionLabel(mode) {
  if (mode === "final") {
    return "Final edition";
  }
  if (mode === "live") {
    return "Live update";
  }
  return "Pregame edition";
}

function buildMatchupTitle(game, awayTeam, homeTeam) {
  const seriesGame = game?.seriesGameNumber ?? 1;
  const gamesInSeries = game?.gamesInSeries ?? game?.seriesStatus?.totalGames;
  const seriesPart = gamesInSeries
    ? `Game ${seriesGame} of ${gamesInSeries}`
    : `Game ${seriesGame}`;
  return `${awayTeam.teamName} @ ${homeTeam.teamName} · ${seriesPart}`;
}

function normalizeGameContext(game, teamId = TEAM_ID) {
  const homeEntry = normalizeTeamEntry(game?.teams?.home, {
    id: teamId,
    name: "Philadelphia Phillies",
    abbreviation: "PHI",
    teamName: "Phillies",
    locationName: "Philadelphia",
  });
  const awayEntry = normalizeTeamEntry(game?.teams?.away, {
    id: null,
    name: "Opponent",
    abbreviation: "OPP",
    teamName: "Opponent",
    locationName: "",
  });
  const homeTeam = homeEntry.team;
  const awayTeam = awayEntry.team;
  const philliesAreHome = Number(homeTeam.id) === teamId
    ? true
    : Number(awayTeam.id) === teamId
    ? false
    : homeTeam.id != null
    ? false
    : true;
  const philliesSide = philliesAreHome ? homeEntry : awayEntry;
  const opponentSide = philliesAreHome ? awayEntry : homeEntry;
  if (Number(philliesSide.team.id) !== teamId) {
    philliesSide.team = {
      ...philliesSide.team,
      id: teamId,
      name: "Philadelphia Phillies",
      abbreviation: "PHI",
      teamName: "Phillies",
      locationName: philliesSide.team.locationName || "Philadelphia",
    };
  }
  if (!opponentSide.team.abbreviation || opponentSide.team.abbreviation === "PHI") {
    opponentSide.team = { ...opponentSide.team, abbreviation: "OPP", teamName: "Opponent", name: "Opponent" };
  }
  return {
    homeEntry,
    awayEntry,
    homeTeam: homeEntry.team,
    awayTeam: awayEntry.team,
    philliesAreHome,
    philliesSide,
    opponentSide,
  };
}

function normalizeTeamEntry(entry = {}, fallbackTeam = {}) {
  const team = entry?.team ?? {};
  return {
    ...entry,
    leagueRecord: entry?.leagueRecord ?? null,
    score: entry?.score == null ? null : Number.isFinite(Number(entry.score)) ? Number(entry.score) : null,
    probablePitcher: entry?.probablePitcher ?? null,
    team: {
      id: team.id ?? fallbackTeam.id ?? null,
      name: team.name ?? fallbackTeam.name ?? "Opponent",
      abbreviation: team.abbreviation ?? fallbackTeam.abbreviation ?? "OPP",
      teamName: team.teamName ?? fallbackTeam.teamName ?? team.name ?? "Opponent",
      locationName: team.locationName ?? fallbackTeam.locationName ?? "",
    },
  };
}

function buildVenueLabel(game, homeTeam) {
  const venue = game?.venue?.name ?? "Venue TBD";
  const location = homeTeam?.locationName;
  return location ? `${venue}, ${location}` : venue;
}

function computeCrawlState(sources = {}) {
  return Object.values(sources).some((value) => value == null) ? "degraded" : "ok";
}

function safeRound(primary, fallback, hardDefault = 0) {
  for (const value of [primary, fallback, hardDefault]) {
    const numeric = Number(value);
    if (Number.isFinite(numeric)) {
      return Math.round(numeric);
    }
  }
  return hardDefault;
}

function safeFormatGameTime(value) {
  if (!value) {
    return "TBD";
  }
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return "TBD";
    }
    return formatGameTime(value);
  } catch {
    return "TBD";
  }
}

function safeFormatShortDate(value) {
  return safeFormatDateLabel(value, formatShortDate, "Upcoming");
}

function safeFormatMonthDay(value) {
  return safeFormatDateLabel(value, formatMonthDay, "TBD");
}

function safeFormatWeekday(value) {
  return safeFormatDateLabel(value, formatWeekday, "Game");
}

function safeFormatDateLabel(value, formatter, fallback) {
  if (!value) {
    return fallback;
  }
  try {
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
      return fallback;
    }
    return formatter(value);
  } catch {
    return fallback;
  }
}

function formatScore(value) {
  if (value == null) {
    return "\u2014";
  }
  const numeric = Number(value);
  return Number.isFinite(numeric) ? String(numeric) : "\u2014";
}

function pickWinnerAbbr(homeEntry, awayEntry) {
  const homeScore = Number(homeEntry?.score);
  const awayScore = Number(awayEntry?.score);
  if (!Number.isFinite(homeScore) || !Number.isFinite(awayScore)) {
    return "TBD";
  }
  return homeScore > awayScore ? homeEntry.team.abbreviation : awayEntry.team.abbreviation;
}

function markCrawlDegraded(status, note = "One or more live data sources were unavailable; safe fallbacks were used.") {
  status.crawl_state = "degraded";
  status.source_notes = dedupeStrings([...(status.source_notes ?? []), note]);
}

function applyStandingsCrawlState(status, standingsRows) {
  if (!standingsRows.length) {
    markCrawlDegraded(status, "NL East standings unavailable; record and standings fields may use schedule or fixture fallback.");
  }
  return status;
}

function buildNextGameMatchup(nextGame) {
  const phi = nextGame?.homePitcher;
  const opp = nextGame?.awayPitcher;
  const teams = nextGame?.matchup ?? "";
  const haveBothPitchers = phi && phi !== "TBD" && opp && opp !== "TBD";
  if (haveBothPitchers) {
    return `${phi} vs ${opp} · ${teams}`.trim();
  }
  if (phi && phi !== "TBD") return `${phi} · ${teams}`.trim();
  if (opp && opp !== "TBD") return `${opp} · ${teams}`.trim();
  return teams || "TBD";
}

function buildDoubleheaderBullet(game) {
  const indicator = game?.doubleHeader;
  if (indicator !== "S" && indicator !== "Y") return null;
  const dhNumber = game?.gameNumber;
  if (!dhNumber) return null;
  const dhLabel = dhNumber === 1 ? "Game 1 of 2" : `Game ${dhNumber} of 2`;
  return `Doubleheader · ${dhLabel}`;
}

function pickActiveGame(games) {
  if (!games.length) {
    return null;
  }

  // Doubleheader handling: prefer the game that is currently in
  // progress; otherwise return the next unfinished game by startTime;
  // otherwise the last final game of the day.
  const byStart = [...games].sort((left, right) =>
    String(left.gameDate ?? "").localeCompare(String(right.gameDate ?? "")),
  );

  const selectable = byStart.filter((game) => !isPostponedOrCanceled(game));

  const live = selectable.find((game) => game?.status?.abstractGameState === "Live");
  if (live) return live;

  const upcoming = selectable.find((game) => game?.status?.abstractGameState === "Preview");
  if (upcoming) return upcoming;

  const finals = selectable.filter((game) => game?.status?.abstractGameState === "Final");
  if (finals.length) return finals[finals.length - 1];

  return selectable[0] ?? null;
}

function isPostponedOrCanceled(game) {
  const statusText = [
    game?.status?.detailedState,
    game?.status?.reason,
    game?.status?.abstractGameCode,
  ].filter(Boolean).join(" ").toLowerCase();
  const statusCode = String(game?.status?.codedGameState ?? game?.status?.statusCode ?? "").toUpperCase();
  return statusCode === "D" || /postponed|cancelled|canceled/.test(statusText);
}

function resolvePitcher(side, fixture, role, pitchHandByPlayerId = null) {
  const probable = side?.probablePitcher;
  if (probable?.fullName) {
    const id = probable.id ?? probable.personId;
    const feedHand = pitchHandByPlayerId && id != null ? pitchHandByPlayerId.get(Number(id)) : null;
    return {
      name: probable.fullName,
      hand: probable.pitchHand?.code ?? feedHand ?? lookupPitcherHand(probable.fullName) ?? "R",
    };
  }

  return { name: "TBD", hand: "R" };
}

function resolveSeriesLabel(game, fallbackLabel) {
  const seriesStatus = game?.seriesStatus;
  if (seriesStatus?.result && typeof seriesStatus.result === "string" && seriesStatus.result.trim()) {
    return seriesStatus.result.trim();
  }

  if (seriesStatus?.description && typeof seriesStatus.description === "string") {
    return seriesStatus.description;
  }

  const gameNumber = game?.seriesGameNumber;
  const gamesInSeries = game?.gamesInSeries ?? seriesStatus?.gamesInSeries;
  if (gameNumber && gamesInSeries) {
    return `Game ${gameNumber} of ${gamesInSeries}`;
  }

  return fallbackLabel;
}

function extractDecisions(boxscore, game = null) {
  const decisions = boxscore?.decisions ?? game?.decisions ?? {};
  const normalize = (entry) => {
    if (!entry) return null;
    return {
      id: entry.id ?? null,
      fullName: entry.fullName ?? entry.name ?? "TBD",
      link: entry.link ?? null,
    };
  };

  return {
    winner: normalize(decisions.winner),
    loser: normalize(decisions.loser),
    save: normalize(decisions.save),
  };
}

function applyFreshnessGuards(data) {
  const mode = data?.meta?.status?.mode ?? "pregame";
  applyPreviewFreshnessGuard(data, mode);
  applyFarmFreshnessGuard(data);
  return data;
}

function applyPreviewFreshnessGuard(data, mode) {
  const preview = data?.sections?.preview;
  if (!preview) {
    return;
  }

  preview.show = mode === "pregame";
  if (preview.show) {
    return;
  }

  preview.preview = mode === "final" ? "Final recap is current" : "Live game coverage is active";
  if (preview.content) {
    preview.content.narrative = [];
    preview.content.pull_quote = "";
  }
}

function applyFarmFreshnessGuard(data) {
  const farm = data?.sections?.farm_system;
  const generatedAt = data?.meta?.generated_at;
  if (!farm?.content) {
    return;
  }

  const isFresh = isRecentlyConfirmed(farm.content.last_confirmed, generatedAt, 3);
  farm.show = isFresh;
  if (isFresh) {
    return;
  }

  farm.preview = "Farm system notes hidden until refreshed";
  farm.chip_label = "Stale";
  farm.chip_tone = "fallback";
  farm.content.affiliate = {
    name: farm.content.affiliate?.name ?? "Lehigh Valley IronPigs",
    level: farm.content.affiliate?.level ?? "Triple-A",
    opponent: "Schedule refresh required",
    game_number: "",
    series_games: "",
    series_dates: "",
    venue: "",
    stream: "",
    manager: "",
    manager_note: "",
  };
  farm.content.names_to_watch = [];
  farm.content.last_confirmed_label = buildFreshnessLabel("Last confirmed", farm.content.last_confirmed);
  data.meta.status.source_notes = dedupeStrings([
    ...(data.meta.status.source_notes ?? []),
    "Farm system notes hidden because the editorial baseline is stale.",
  ]);
}

function isRecentlyConfirmed(lastConfirmedIso, generatedAtIso, maxAgeDays) {
  if (!lastConfirmedIso || !generatedAtIso) {
    return false;
  }
  const lastConfirmed = new Date(lastConfirmedIso);
  const generatedAt = new Date(generatedAtIso);
  if (Number.isNaN(lastConfirmed.getTime()) || Number.isNaN(generatedAt.getTime())) {
    return false;
  }
  const ageMs = generatedAt.getTime() - lastConfirmed.getTime();
  return ageMs >= 0 && ageMs <= maxAgeDays * 24 * 60 * 60 * 1000;
}

function buildLineupSection(context) {
  const { fixture, boxscore, handednessByPlayerId, philliesAreHome, homeTeam, awayTeam, starters, firstPitch, opponentAbbr } = context;
  const homeAbbr = homeTeam.abbreviation;
  const awayAbbr = awayTeam.abbreviation;

  const homeBox = boxscore?.teams?.home ?? null;
  const awayBox = boxscore?.teams?.away ?? null;

  const homeOrder = extractBattingOrder(homeBox, handednessByPlayerId);
  const awayOrder = extractBattingOrder(awayBox, handednessByPlayerId);

  const homeAnnounced = homeOrder.length === 9;
  const awayAnnounced = awayOrder.length === 9;
  const announced = homeAnnounced && awayAnnounced;

  const phiOrder = homeAnnounced && philliesAreHome ? homeOrder
    : awayAnnounced && !philliesAreHome ? awayOrder
    : buildTbdBattingOrder("PHI");
  const oppOrder = homeAnnounced && !philliesAreHome ? homeOrder
    : awayAnnounced && philliesAreHome ? awayOrder
    : buildTbdBattingOrder(opponentAbbr);

  const homeStarter = {
    team: homeAbbr,
    name: starters.home?.name ?? "TBD",
    hand: starters.home?.hand ?? "R",
  };
  const awayStarter = {
    team: awayAbbr,
    name: starters.away?.name ?? "TBD",
    hand: starters.away?.hand ?? "R",
  };

  const mode = announced ? "official" : "pending";
  const modeLabel = mode === "official" ? "Official" : "Pending";

  const statusNote = mode === "official"
    ? `Official batting orders confirmed for today's ${awayAbbr} at ${homeAbbr} game.`
    : "Lineups post about two hours before first pitch. Holding until MLB confirms.";

  const preview = mode === "official"
    ? `${homeAbbr} order set · ${starters.phi?.name ?? "TBD"} vs ${starters.opp?.name ?? "TBD"}`
    : `Lineups pending · ${starters.phi?.name ?? "TBD"} vs ${starters.opp?.name ?? "TBD"}`;

  return {
    preview,
    content: {
      status_note: statusNote,
      announced,
      mode,
      mode_label: modeLabel,
      // Template toggle: render the 9x2 batting order grid only when MLB
      // confirms both lineups. Fixture projections are not canonical.
      show_orders: announced,
      first_pitch: firstPitch,
      starters: {
        home: homeStarter,
        away: awayStarter,
        phi: { team: "PHI", name: starters.phi?.name ?? "TBD", hand: starters.phi?.hand ?? "R" },
        opp: { team: opponentAbbr, name: starters.opp?.name ?? "TBD", hand: starters.opp?.hand ?? "R" },
      },
      batting_order: {
        home: philliesAreHome ? phiOrder : oppOrder,
        away: philliesAreHome ? oppOrder : phiOrder,
        phi: phiOrder,
        opp: oppOrder,
      },
    },
  };
}

// Sentinel row used when a full lineup is not yet posted. The template
// detects these rows via mode === "pending" and renders a single
// "lineup pending" message instead of nine numbered filler names.
// The unused teamAbbr is preserved for callers still labelling by team.
function buildTbdBattingOrder(_teamAbbr) {
  return Array.from({ length: 9 }, (_, index) => ({
    slot: index + 1,
    name: "Pending",
    position: "",
    bats: "",
  }));
}

// Build a Map from numeric player id -> batSide.code ("L" | "R" | "S")
// using the feed/live response's gameData.players. The boxscore endpoint
// thins `person` to {id, fullName, link} and drops batSide, so this is
// the canonical source for server-side handedness.
function buildHandednessIndex(gameFeed) {
  const index = new Map();
  const players = gameFeed?.gameData?.players;
  if (!players || typeof players !== "object") return index;
  for (const record of Object.values(players)) {
    const id = Number(record?.id);
    const code = record?.batSide?.code;
    if (Number.isFinite(id) && typeof code === "string" && code.length > 0) {
      index.set(id, code);
    }
  }
  return index;
}

function buildPitchHandIndex(gameFeed) {
  const index = new Map();
  const players = gameFeed?.gameData?.players;
  if (!players || typeof players !== "object") return index;
  for (const record of Object.values(players)) {
    const id = Number(record?.id);
    const code = record?.pitchHand?.code;
    if (Number.isFinite(id) && typeof code === "string" && code.length > 0) {
      index.set(id, code);
    }
  }
  return index;
}

const PLAY_EVENT_TYPES = new Set([
  "home_run",
  "extra_base_hit",
  "single",
  "walk_hbp",
  "reached_on_error",
  "strikeout",
  "out",
  "other",
]);

function normalizeGamePlays(gameFeed, context = {}) {
  const plays = gameFeed?.liveData?.plays?.allPlays;
  if (!Array.isArray(plays)) return [];

  const homeAbbr = context.homeTeam?.abbreviation ?? "HOME";
  const awayAbbr = context.awayTeam?.abbreviation ?? "AWAY";
  const philliesAbbr = context.philliesAreHome ? homeAbbr : awayAbbr;
  const opponentAbbr = context.philliesAreHome ? awayAbbr : homeAbbr;

  let previousAwayScore = 0;
  let previousHomeScore = 0;

  return plays
    .map((play, index) => {
      const normalized = normalizePlateAppearance(play, index, {
        gamePk: context.gamePk,
        homeAbbr,
        awayAbbr,
        philliesAbbr,
        opponentAbbr,
        previousAwayScore,
        previousHomeScore,
      });
      const awayScore = numberOrNull(play?.result?.awayScore);
      const homeScore = numberOrNull(play?.result?.homeScore);
      if (awayScore != null) previousAwayScore = awayScore;
      if (homeScore != null) previousHomeScore = homeScore;
      return normalized;
    })
    .filter(Boolean);
}

function normalizePlateAppearance(play, index, context) {
  const inning = Number(play?.about?.inning);
  const half = normalizeHalfInning(play?.about?.halfInning);
  if (!Number.isFinite(inning) || !half) return null;

  const team = half === "top" ? context.awayAbbr : context.homeAbbr;
  const eventType = normalizePlayEventType(play);
  const batter = play?.matchup?.batter ?? play?.matchup?.batterSnapshot;
  const actor = batter?.fullName ?? play?.result?.player?.fullName ?? "Unknown batter";
  const actorId = Number(batter?.id ?? play?.result?.player?.id);
  const description = clampPlayDetail(play?.result?.description ?? play?.result?.event ?? eventLabel(eventType));
  const awayScore = numberOrNull(play?.result?.awayScore);
  const homeScore = numberOrNull(play?.result?.homeScore);
  const rbiRuns = Math.max(0, Number(play?.result?.rbi) || 0);
  const runs = calculatePlayRuns({
    team,
    homeAbbr: context.homeAbbr,
    awayAbbr: context.awayAbbr,
    homeScore,
    awayScore,
    previousHomeScore: context.previousHomeScore,
    previousAwayScore: context.previousAwayScore,
  }) ?? rbiRuns;
  const isScoring = play?.about?.isScoringPlay === true || runs > 0 || rbiRuns > 0;

  return {
    id: `${context.gamePk ?? "game"}:${play?.about?.atBatIndex ?? index}`,
    inning,
    half,
    team,
    event_type: PLAY_EVENT_TYPES.has(eventType) ? eventType : "other",
    actor,
    actor_id: Number.isFinite(actorId) ? actorId : null,
    detail: description,
    score_after: formatPlayScore({
      homeScore,
      awayScore,
      philliesAbbr: context.philliesAbbr,
      opponentAbbr: context.opponentAbbr,
      philliesAreHome: context.philliesAbbr === context.homeAbbr,
    }),
    runs,
    is_scoring: isScoring,
    is_key: isScoring || eventType === "home_run" || eventType === "extra_base_hit",
  };
}

function normalizeGameLinescore(gameFeed, game = null) {
  const source = gameFeed?.liveData?.linescore ?? game?.linescore;
  if (!source || typeof source !== "object") return null;
  const innings = Array.isArray(source.innings)
    ? source.innings.map((inning, index) => ({
        num: Number(inning?.num ?? index + 1),
        away: normalizeLineTeam(inning?.away),
        home: normalizeLineTeam(inning?.home),
      }))
    : [];

  return {
    currentInning: numberOrNull(source.currentInning),
    currentInningOrdinal: source.currentInningOrdinal ?? "",
    inningState: source.inningState ?? "",
    isTopInning: source.isTopInning === true,
    outs: numberOrNull(source.outs),
    teams: {
      away: normalizeLineTeam(source.teams?.away),
      home: normalizeLineTeam(source.teams?.home),
    },
    innings,
  };
}

function calculatePlayRuns({
  team,
  homeAbbr,
  awayAbbr,
  homeScore,
  awayScore,
  previousHomeScore,
  previousAwayScore,
}) {
  if (team === homeAbbr && homeScore != null && previousHomeScore != null) {
    return Math.max(0, homeScore - previousHomeScore);
  }
  if (team === awayAbbr && awayScore != null && previousAwayScore != null) {
    return Math.max(0, awayScore - previousAwayScore);
  }
  return null;
}

function normalizeLiveSituation(gameFeed) {
  const linescore = gameFeed?.liveData?.linescore;
  if (!linescore || typeof linescore !== "object") return null;
  const currentPlay = gameFeed?.liveData?.plays?.currentPlay;
  const batter = linescore.offense?.batter ?? currentPlay?.matchup?.batter;
  if (!batter?.fullName) return null;

  const pitcher = linescore.defense?.pitcher ?? currentPlay?.matchup?.pitcher;
  const pitches = Array.isArray(currentPlay?.playEvents)
    ? currentPlay.playEvents.map(normalizePitchCode).filter(Boolean)
    : [];

  return {
    batter: {
      name: batter.fullName,
      meta: pitcher?.fullName ? `vs ${pitcher.fullName}` : "",
    },
    pitches,
    count: {
      balls: numberOrZero(linescore.balls),
      strikes: numberOrZero(linescore.strikes),
      outs: numberOrZero(linescore.outs),
    },
    bases: {
      first: Boolean(linescore.offense?.first),
      second: Boolean(linescore.offense?.second),
      third: Boolean(linescore.offense?.third),
    },
    status: linescore.currentInningOrdinal
      ? `${linescore.inningState ?? "Live"} ${linescore.currentInningOrdinal}`.trim()
      : "Live",
  };
}

function normalizeLineTeam(team = {}) {
  return {
    runs: numberOrNull(team?.runs),
    hits: numberOrNull(team?.hits),
    errors: numberOrNull(team?.errors),
  };
}

function normalizeHalfInning(value) {
  const half = String(value ?? "").toLowerCase();
  if (half === "top" || half === "bottom") return half;
  return null;
}

function normalizePlayEventType(play) {
  const eventType = String(play?.result?.eventType ?? "").toLowerCase();
  const event = String(play?.result?.event ?? "").toLowerCase();

  if (eventType === "home_run" || event.includes("home run") || event.includes("homers")) return "home_run";
  if (["double", "triple"].includes(eventType) || /\b(double|triple)\b/.test(event)) return "extra_base_hit";
  if (eventType === "single" || /\bsingle\b/.test(event)) return "single";
  if (["walk", "intent_walk", "hit_by_pitch"].includes(eventType) || /walk|hit by pitch/.test(event)) return "walk_hbp";
  if (eventType === "field_error" || /error/.test(event)) return "reached_on_error";
  if (eventType === "strikeout" || /strikeout|strikes out|called out on strikes/.test(event)) return "strikeout";
  if (isOutEvent(eventType, event)) return "out";
  return "other";
}

function isOutEvent(eventType, event) {
  if (eventType.endsWith("_out")) return true;
  return /groundout|flyout|lineout|pop out|forceout|double play|sac bunt|sac fly|out/.test(event);
}

function eventLabel(type) {
  switch (type) {
    case "home_run": return "Home run";
    case "extra_base_hit": return "Extra-base hit";
    case "single": return "Single";
    case "walk_hbp": return "Walk / HBP";
    case "reached_on_error": return "Reached on error";
    case "strikeout": return "Strikeout";
    case "out": return "Out";
    default: return "Play";
  }
}

function clampPlayDetail(value, maxLength = 132) {
  const text = String(value ?? "").replace(/\s+/g, " ").trim();
  if (text.length <= maxLength) return text || "Play detail pending";
  return `${text.slice(0, maxLength - 1).trimEnd()}\u2026`;
}

function formatPlayScore({ homeScore, awayScore, philliesAbbr, opponentAbbr, philliesAreHome }) {
  if (homeScore == null || awayScore == null) return "";
  const phiScore = philliesAreHome ? homeScore : awayScore;
  const oppScore = philliesAreHome ? awayScore : homeScore;
  return `${philliesAbbr} ${phiScore}, ${opponentAbbr} ${oppScore}`;
}

function normalizePitchCode(event) {
  if (!event?.isPitch) return null;
  const code = String(event?.details?.call?.code ?? "").toUpperCase();
  if (code === "B" || code === "I" || code === "P") return "B";
  if (code === "S" || code === "C" || code === "M") return "S";
  if (code === "F") return "F";
  if (event?.details?.isInPlay === true || code === "X") return "X";
  return null;
}

function numberOrNull(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

function numberOrZero(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function extractBattingOrder(teamBox, handednessByPlayerId = null) {
  if (!teamBox?.players) {
    return [];
  }

  const entries = Object.values(teamBox.players)
    .filter((player) => typeof player?.battingOrder === "string" && player.battingOrder.endsWith("00"))
    .map((player) => {
      // Priority for bats: feed/live gameData (canonical, has batSide) >
      // any fallback the boxscore happened to carry > "R" last resort.
      // Pre-fix: boxscore's thin `person` never had batSide, so every
      // batter defaulted to "R".
      const playerId = player.person?.id ?? player.personId;
      const feedBatSide = handednessByPlayerId && playerId != null
        ? handednessByPlayerId.get(Number(playerId))
        : undefined;
      return {
        slot: Number(player.battingOrder) / 100,
        name: player.person?.fullName ?? "TBD",
        position: player.position?.abbreviation ?? "",
        bats: feedBatSide ?? player.person?.batSide?.code ?? player.batSide?.code ?? "R",
      };
    })
    .filter((entry) => entry.slot >= 1 && entry.slot <= 9)
    .sort((left, right) => left.slot - right.slot);

  const seen = new Set();
  const deduped = [];
  for (const entry of entries) {
    if (seen.has(entry.slot)) {
      continue;
    }
    seen.add(entry.slot);
    deduped.push(entry);
  }

  return deduped.length === 9 ? deduped : [];
}

function buildOffDayPayload(fixture, nextGames, overrides, sources = {}) {
  const data = cloneJson(fixture);
  const nextGame = nextGames[0] ?? null;

  data.meta.schema_version = fixture.meta.schema_version ?? SCHEMA_VERSION;
  data.meta.date = TODAY;
  data.meta.generated_at = new Date().toISOString();
  data.meta.off_day = true;
  data.meta.show_sections = false;
  data.meta.status = {
    ...fixture.meta.status,
    mode: "off_day",
    mode_label: "Off Day",
    crawl_state: computeCrawlState(sources),
    enrich_state: "skipped",
    enrich_label: "No game today. Archive and next-game mode published.",
    generated_at_et: formatGeneratedAtEt(data.meta.generated_at),
    source_notes: buildSourceNotes(null, fixture, overrides),
  };
  if (data.meta.status.crawl_state === "degraded") {
    markCrawlDegraded(data.meta.status);
  }

  if (nextGame) {
    data.next_game = {
      ...data.next_game,
      label: "Next Game",
      matchup: `${nextGame.homePitcher} vs ${nextGame.awayPitcher} · ${nextGame.matchup}`,
      date: nextGame.dateLabel,
      time: nextGame.timeLabel,
      broadcast: nextGame.broadcast ?? fixture.next_game.broadcast,
      venue: nextGame.venue,
    };
  }

  data.hero = {
    mode: "off_day",
    label: "Off Day",
    headline: "No Phillies game today",
    dek: nextGame ? `Next up: ${data.next_game.matchup}` : "Next matchup pending",
    summary: "Use the archive to catch up or check the next scheduled game window.",
    cards: [
      { label: "Next Game", value: data.next_game.date },
      { label: "First Pitch", value: data.next_game.time },
      { label: "Watch", value: data.next_game.broadcast },
    ],
    bullets: [
      nextGame ? data.next_game.matchup : "Schedule update pending",
      nextGame ? data.next_game.venue : "Venue update pending",
      "Archive mode is active until the next issue is generated.",
    ],
    next_label: data.next_game.label,
    next_value: `${data.next_game.matchup} · ${data.next_game.date} · ${data.next_game.time}`,
  };

  data.sections.preview.content.up_next = buildUpNext(nextGames, fixture.sections.preview.content.up_next);
  data.ticker = buildOffDayTicker(data, nextGame);
  applyOverrides(data, overrides);
  return data;
}

function buildHero(data, game) {
  const mode = data.meta.status.mode;
  const linescore = game.linescore ?? {};
  const { philliesAreHome, philliesSide, opponentSide } = normalizeGameContext(game);

  if (mode === "final") {
    const decisions = data.sections.recap.content.decisions ?? {};
    const winnerName = decisions.winner?.fullName ?? "TBD";
    const saveName = decisions.save?.fullName;
    const winCard = saveName
      ? { label: "WP / SV", value: `${winnerName} / ${saveName}` }
      : { label: "Winning Pitcher", value: winnerName };

    return {
      mode,
      label: "Final",
      headline: data.sections.recap.content.result.summary_line,
      dek: data.sections.recap.preview,
      summary: data.sections.recap.content.pull_quote,
      cards: [
        winCard,
        { label: "Venue", value: data.sections.game_status.content.venue },
        { label: "Series", value: data.sections.game_status.content.series.label },
      ],
      bullets: data.sections.recap.content.key_performers.slice(0, 3).map((performer) => `${performer.name}: ${performer.line}`),
      next_label: data.next_game.label,
      next_value: `${data.next_game.matchup} · ${data.next_game.date} · ${data.next_game.time}`,
    };
  }

  if (mode === "live") {
    const inning = linescore.currentInningOrdinal ? `${linescore.inningState} ${linescore.currentInningOrdinal}` : game.status?.detailedState;
    const outs = typeof linescore.outs === "number" ? `${linescore.outs} out${linescore.outs === 1 ? "" : "s"}` : "In progress";
    const batter = linescore.offense?.batter?.fullName ?? "Current batter pending";
    const defaultPitcher = linescore.isTopInning
      ? data.sections.game_status.content.starters.home.name
      : data.sections.game_status.content.starters.away.name;
    const pitcher = linescore.defense?.pitcher?.fullName ?? defaultPitcher;
    const seriesContext = buildSeriesContext(data.sections.game_status.content.series.label);

    return {
      mode,
      label: "Live",
      headline: `${philliesSide.team.abbreviation} ${formatScore(philliesSide.score)}, ${opponentSide.team.abbreviation} ${formatScore(opponentSide.score)}`,
      dek: `${inning} · ${outs}`,
      summary: `${batter} is up against ${pitcher}.${seriesContext ? ` ${seriesContext}` : ""}`,
      cards: [
        { label: "Venue", value: data.sections.game_status.content.venue },
        { label: "Broadcast", value: buildBroadcastLine(data.sections.game_status.content.broadcast) },
        { label: "Weather", value: `${data.sections.game_status.content.weather.temp_f}° · ${data.sections.game_status.content.weather.condition}` },
      ],
      bullets: [
        `${batter} at the plate`,
        `${pitcher} on the mound`,
        `${data.sections.game_status.content.venue}`,
      ],
      next_label: data.next_game.label,
      next_value: `${data.next_game.matchup} · ${data.next_game.date} · ${data.next_game.time}`,
    };
  }

  const starters = data.sections.game_status.content.starters;
  const dhBullet = buildDoubleheaderBullet(game);
  return {
    mode: "pregame",
    label: "Pregame",
    headline: data.sections.game_status.content.matchup,
    dek: `${starters.phi.name} vs ${starters.opp.name}`,
    summary: data.sections.preview.preview,
    cards: [
      { label: "First Pitch", value: data.sections.game_status.content.first_pitch },
      { label: "Venue", value: data.sections.game_status.content.venue },
      { label: "Watch", value: buildBroadcastLine(data.sections.game_status.content.broadcast) },
    ],
    bullets: [
      `${data.sections.game_status.content.weather.temp_f}° · ${data.sections.game_status.content.weather.condition} · ${data.sections.game_status.content.weather.wind}`,
      data.sections.game_status.content.series.label,
      dhBullet,
    ].filter((line) => typeof line === "string" && line.trim().length > 0),
    next_label: data.next_game.label,
    next_value: `${data.next_game.matchup} · ${data.next_game.date} · ${data.next_game.time}`,
  };
}

function buildGameStatusPreview(mode) {
  if (mode === "live") {
    return "Live tracker, starters, and park notes";
  }
  if (mode === "final") {
    return "Final line, starters, and park notes";
  }
  return "Starters, live tracker, and park notes";
}

function buildTicker(data, transactionResponse, weather) {
  const gameWeather = data.sections.game_status.content.weather;
  const items = [
    { text: `PHI ${data.record.wins}-${data.record.losses}`, highlight: true },
    {
      text: `${data.sections.game_status.content.matchup} · ${data.sections.game_status.content.first_pitch}`,
      highlight: false,
    },
    {
      text: `${data.sections.game_status.content.starters.phi.name} vs ${data.sections.game_status.content.starters.opp.name}`,
      highlight: true,
    },
    {
      text: `${data.sections.game_status.content.broadcast.tv} · ${data.sections.game_status.content.broadcast.radio}`,
      highlight: false,
    },
    {
      text: `${safeRound(weather.temperature_2m, gameWeather.temp_f, 72)}° · ${gameWeather.condition} · gusts ${safeRound(weather.wind_gusts_10m, gameWeather.gusts_mph, 0)} mph`,
      highlight: false,
    },
  ];

  for (const transaction of transactionResponse?.transactions ?? []) {
    items.push({
      text: transaction.description.replace(/^Philadelphia Phillies\s+/i, ""),
      highlight: /rehab|assigned/i.test(transaction.description),
    });
  }

  for (const item of loadDailyProphet()) {
    items.push(item);
  }

  return items.slice(0, 9);
}

function buildOffDayTicker(data, nextGame) {
  const items = [
    { text: `PHI ${data.record.wins}-${data.record.losses}`, highlight: true },
    {
      text: nextGame
        ? `${data.next_game.matchup} · ${data.next_game.date} · ${data.next_game.time}`
        : "Next Phillies game pending schedule refresh",
      highlight: false,
    },
  ];

  if (nextGame?.broadcast) {
    items.push({ text: nextGame.broadcast, highlight: false });
  }

  items.push({ text: "Off day", highlight: false });
  return items;
}

function buildSourceNotes(transactionResponse, fixture, overrides) {
  const notes = [];

  if (transactionResponse?.transactions?.some((transaction) => /rehab assignment/i.test(transaction.description))) {
    notes.push("Rehab assignment notes are refreshed from the MLB transactions feed.");
  }

  if (overrides) {
    notes.push(`Editorial overrides applied from overrides/${TODAY}.json.`);
  }

  if (existsSync("./daily-prophet.json")) {
    notes.push("Daily Prophet notes injected into ticker.");
  }

  return dedupeStrings(notes);
}

async function buildRotation(nextGames, fallback) {
  if (!nextGames.length) {
    return [];
  }

  const pitcherIds = nextGames
    .slice(0, 5)
    .map((game) => game.homePitcherId)
    .filter(Boolean);

  const statsMap = await fetchPitcherStats(pitcherIds);

  return nextGames.slice(0, 5).map((game, index) => {
    const stats = statsMap.get(game.homePitcherId) ?? {};
    const hasLiveProbable = Boolean(game.homePitcherId) && game.homePitcher && game.homePitcher !== "TBD";
    return {
      date: game.shortDate,
      pitcher: game.homePitcher,
      opponent: game.opponentAbbr,
      hand: fallback[index]?.hand ?? "R",
      era: stats.era ?? "",
      record: stats.wins != null ? `${stats.wins}-${stats.losses}` : "",
      source: hasLiveProbable ? "live" : "fallback",
    };
  });
}

function buildStandingsPreview(teams) {
  const phi = teams.find((t) => t.is_phi);
  if (!phi) {
    return "NL East standings unavailable";
  }

  return `PHI ${phi.wins}-${phi.losses} · ${phi.gb === "\u2014" ? "1st" : `${phi.gb} GB`} · ${phi.streak}`;
}

function applyStandingRecord(record = {}, standings = []) {
  const phi = standings.find((team) => team.is_phi);
  if (!phi) {
    return record;
  }

  return {
    ...record,
    wins: phi.wins ?? record.wins,
    losses: phi.losses ?? record.losses,
    streak: phi.streak ?? record.streak,
    division_rank: phi.division_rank ?? record.division_rank,
    games_back: phi.gb ?? record.games_back,
  };
}

// Pulled out of applyStandingRecord because the schedule endpoint's
// philliesSide.leagueRecord is the freshest source for W-L (already applied
// upstream when the payload was built). Standings reconciles the slower-
// changing fields — streak and division rank — without re-stamping W-L.
function updateRecordFromStandings(record, teams) {
  const phi = teams.find((team) => team.is_phi);
  if (!phi) return record;

  return {
    ...record,
    streak: phi.streak || record.streak,
    division_rank: Number.isFinite(phi.division_rank) ? phi.division_rank : record.division_rank,
  };
}

function reconcileRecordStreakWithLastFinal(record = {}, lastFinal = null) {
  if (!lastFinal || (lastFinal.outcome !== "W" && lastFinal.outcome !== "L")) {
    return record;
  }
  const current = String(record.streak ?? "").trim();
  if (current[0]?.toUpperCase() === lastFinal.outcome) {
    return record;
  }
  return {
    ...record,
    streak: `${lastFinal.outcome}1`,
  };
}

function reconcilePayloadStreakWithLastFinal(data = {}, lastFinal = null) {
  if (!lastFinal || (lastFinal.outcome !== "W" && lastFinal.outcome !== "L")) {
    return data;
  }

  data.record = reconcileRecordStreakWithLastFinal(data.record ?? {}, lastFinal);

  const teams = data.sections?.standings?.content?.teams;
  if (Array.isArray(teams)) {
    const streak = data.record?.streak ?? `${lastFinal.outcome}1`;
    const reconciledTeams = teams.map((team) => (
      isPhilliesStandingRow(team)
        ? { ...team, streak }
        : team
    ));
    data.sections.standings.content.teams = reconciledTeams;
    data.sections.standings.preview = buildStandingsPreview(reconciledTeams);
  }

  return data;
}

function extractLastFinalFromGame(game, teamId = TEAM_ID) {
  if (!isFinalGame(game)) {
    return null;
  }
  const { philliesAreHome, philliesSide, opponentSide } = normalizeGameContext(game, teamId);
  const phiRuns = philliesSide.score;
  const oppRuns = opponentSide.score;
  if (!Number.isFinite(phiRuns) || !Number.isFinite(oppRuns)) {
    return null;
  }

  return {
    date: game.officialDate ?? String(game.gameDate ?? TODAY).slice(0, 10),
    game_pk: game.gamePk ?? null,
    phi_runs: phiRuns,
    opp_runs: oppRuns,
    opp_abbr: opponentSide.team.abbreviation ?? opponentSide.team.teamCode?.toUpperCase() ?? "OPP",
    outcome: phiRuns > oppRuns ? "W" : "L",
    venue_is_home: philliesAreHome,
  };
}

function isPhilliesStandingRow(team = {}) {
  return team.is_phi || team.abbr === "PHI" || team.team === "PHI";
}

function buildUpNext(nextGames, _fallback) {
  const upcoming = nextGames.length > 1 ? nextGames.slice(1, 4) : nextGames.slice(0, 3);
  return upcoming.map((game) => ({
    date: game.dateLabel,
    matchup: `${game.homePitcher} vs ${game.awayPitcher}`,
    time: game.timeLabel,
    broadcast: game.broadcast ?? "TBD",
  }));
}

function buildRosterHighlights(rosterResponse, transactionResponse, fallback) {
  const rosterNames = new Set((rosterResponse?.roster ?? []).map((entry) => entry.person.fullName));
  const highlights = fallback.filter((entry) => rosterNames.has(entry.name));
  const transactions = transactionResponse?.transactions ?? [];

  for (const transaction of transactions) {
    if (/minor league contract/i.test(transaction.description)) {
      highlights.push({
        name: transaction.person.fullName,
        position: inferPositionFromDescription(transaction.description),
        status: "milb",
        note: shortTransactionNote(transaction.description),
      });
    }
  }

  const deduped = [];
  const seen = new Set();
  for (const item of highlights) {
    if (seen.has(item.name)) {
      continue;
    }
    seen.add(item.name);
    deduped.push(item);
  }

  return deduped.slice(0, 5);
}

function buildRosterPreview(highlights = [], transactionResponse = null, rosterResponse = null) {
  const transactions = transactionResponse?.transactions ?? [];
  const todayMoves = transactions
    .map((transaction) => shortTransactionNote(transaction.description ?? ""))
    .filter(Boolean)
    .slice(0, 2);
  if (todayMoves.length) {
    return todayMoves.join(" · ");
  }

  const activeNames = new Set((rosterResponse?.roster ?? []).map((entry) => entry.person?.fullName).filter(Boolean));
  const activeHighlights = highlights
    .filter((entry) => entry.status === "active" || activeNames.has(entry.name))
    .map((entry) => entry.name)
    .filter(Boolean)
    .slice(0, 2);
  if (activeHighlights.length) {
    return `${activeHighlights.join(" + ")} active`;
  }

  return rosterResponse?.roster ? "Roster feed refreshed" : "Roster feed unavailable";
}

function mergeInjuryEntries(fallbackEntries, injuryResponse, transactionResponse, generatedAtIso = null, fallbackGeneratedAtIso = null) {
  const transactions = transactionResponse?.transactions ?? [];
  const transactionState = buildTransactionInjuryState(transactions);
  const transactionDescriptions = new Map(
    transactions.map((transaction) => [transaction.person?.fullName, transaction.description]),
  );

  const liveInjuries = normalizeLiveInjuries(injuryResponse);
  const byName = new Map();

  if (transactionState.hasData) {
    for (const injury of transactionState.activeInjuries.values()) {
      const fallback = fallbackEntries.find((entry) => entry.name === injury.name) ?? {};
      byName.set(injury.name, {
        ...fallback,
        ...injury,
        injury: injury.injury || fallback.injury || "",
        source: "live",
        last_confirmed: generatedAtIso ?? fallback.last_confirmed ?? fallbackGeneratedAtIso ?? null,
      });
    }
  }

  // Overlay live MLB data. New entries are appended; known entries get
  // fresher injury + status text pulled from the feed.
  for (const injury of liveInjuries) {
    const existing = byName.get(injury.name);
    if (existing) {
      byName.set(injury.name, {
        ...existing,
        injury: injury.injury ?? existing.injury,
        status_note: injury.status_note ?? existing.status_note,
        il_type: injury.il_type ?? existing.il_type,
        badge: injury.badge ?? existing.badge,
        position: injury.position ?? existing.position,
        retroactive_to: injury.retroactive_to ?? existing.retroactive_to,
        first_eligible: injury.first_eligible ?? existing.first_eligible,
        source: "live",
        last_confirmed: generatedAtIso ?? existing.last_confirmed ?? fallbackGeneratedAtIso ?? null,
      });
      continue;
    }

    byName.set(injury.name, {
      ...injury,
      source: "live",
      last_confirmed: generatedAtIso ?? fallbackGeneratedAtIso ?? null,
    });
  }

  // Overlay rehab assignment notes from the transactions feed, which update
  // faster than the injuries feed for in-progress rehab outings.
  for (const [name, description] of transactionDescriptions.entries()) {
    if (!name || !description) {
      continue;
    }
    if (!/rehab assignment/i.test(description)) {
      continue;
    }
    const existing = byName.get(name);
    if (existing) {
      byName.set(name, {
        ...existing,
        status_note: shortTransactionNote(description),
        badge: existing.badge ?? "rehab",
        source: "live",
        last_confirmed: generatedAtIso ?? existing.last_confirmed ?? fallbackGeneratedAtIso ?? null,
      });
    }
  }

  return Array.from(byName.values()).map((entry) => annotateFreshness(entry, fallbackGeneratedAtIso));
}

function hasTransactionInjuryData(transactionResponse) {
  return (transactionResponse?.transactions ?? []).some((transaction) =>
    /injured list|disabled list|10-day|15-day|60-day|activated/i.test(transaction.description ?? ""),
  );
}

function buildTransactionInjuryState(transactions = []) {
  const activeInjuries = new Map();
  let hasData = false;

  const sorted = [...transactions].sort((left, right) =>
    String(left.effectiveDate ?? left.date ?? "").localeCompare(String(right.effectiveDate ?? right.date ?? "")),
  );

  for (const transaction of sorted) {
    const description = transaction.description ?? "";
    const name = transaction.person?.fullName;
    if (!name || !description) {
      continue;
    }

    if (/activated .* from the .*injured list/i.test(description)) {
      hasData = true;
      activeInjuries.delete(name);
      continue;
    }

    if (/placed .* on the .*injured list/i.test(description) || /transferred .* injured list .* injured list/i.test(description)) {
      hasData = true;
      activeInjuries.set(name, buildInjuryEntryFromTransaction(transaction));
    }
  }

  return { hasData, activeInjuries };
}

function buildInjuryEntryFromTransaction(transaction) {
  const description = transaction.description ?? "";
  const ilType = extractIlType(description);
  return {
    name: transaction.person?.fullName,
    position: extractPositionFromDescription(description),
    il_type: ilType,
    badge: "il",
    injury: extractInjuryDescription(description),
    status_note: shortTransactionNote(description),
    retroactive_to: extractRetroactiveDate(description, transaction.effectiveDate ?? transaction.date),
    first_eligible: null,
  };
}

function extractIlType(description) {
  const matches = [...String(description).matchAll(/(\d+)[- ]?day injured list/gi)];
  const value = matches[matches.length - 1]?.[1];
  return value ? `${value}-Day` : "IL";
}

function extractPositionFromDescription(description) {
  const match = String(description).match(/Philadelphia Phillies\s+(?:placed|transferred)\s+([A-Z0-9]{1,3})\s+/i);
  return match?.[1]?.toUpperCase() ?? inferPositionFromDescription(description);
}

function extractInjuryDescription(description) {
  const sentences = String(description)
    .split(".")
    .map((part) => part.trim())
    .filter(Boolean);
  return sentences[sentences.length - 1] ?? "";
}

function extractRetroactiveDate(description, fallbackDate) {
  const match = String(description).match(/retroactive to ([A-Za-z]+ \d{1,2}, \d{4})/i);
  if (!match) {
    return fallbackDate ?? null;
  }
  const parsed = Date.parse(`${match[1]} 12:00:00 GMT`);
  if (Number.isNaN(parsed)) {
    return fallbackDate ?? null;
  }
  return new Date(parsed).toISOString().slice(0, 10);
}

function buildInjuryFooterNote(entries, transactionFeedAvailable) {
  if (!transactionFeedAvailable) {
    return "Injury status unavailable because MLB injury and transaction feeds did not return current data.";
  }
  if (!entries.length) {
    return "No active Phillies injured list entries found in the MLB transactions feed.";
  }
  return "Injury status is rebuilt from the MLB transactions feed when the injuries endpoint is unavailable.";
}

function buildInjuryPreview(entries = []) {
  const liveEntries = entries.filter((entry) => entry.source === "live");
  if (!liveEntries.length) {
    return "No active Phillies IL entries found";
  }

  return liveEntries
    .slice(0, 3)
    .map((entry) => {
      const position = entry.position ? ` ${entry.position}` : "";
      const injury = entry.injury ? ` · ${entry.injury}` : "";
      return `${entry.name}${position}${injury}`;
    })
    .join(" · ");
}

function normalizeLiveInjuries(injuryResponse) {
  const entries = injuryResponse?.injuries ?? injuryResponse?.roster ?? [];
  return entries
    .map((entry) => {
      const name = entry?.person?.fullName ?? entry?.playerName ?? entry?.name;
      if (!name) {
        return null;
      }

      const ilType = entry?.status?.description?.match(/\d+[- ]?day/i)?.[0]
        ?? entry?.injuryListType
        ?? entry?.ilType
        ?? entry?.status?.code
        ?? "15-Day";

      return {
        name,
        position: entry?.position?.abbreviation ?? entry?.positionAbbreviation ?? "",
        il_type: ilType.replace(/\s+/g, "-"),
        badge: /day/i.test(String(ilType)) ? "il" : "dtd",
        injury: entry?.injuryDescription ?? entry?.comment ?? entry?.note ?? "",
        status_note: entry?.statusNote ?? entry?.description ?? "",
        retroactive_to: entry?.retroActiveDate ?? entry?.retroactiveDate ?? null,
        first_eligible: entry?.dateEligibleToReturn ?? entry?.firstEligibleDate ?? null,
      };
    })
    .filter(Boolean);
}

function collectUpcomingGames(scheduleResponse, teamId) {
  const games = [];

  for (const date of scheduleResponse?.dates ?? []) {
    for (const game of date.games ?? []) {
      if (isPostponedOrCanceled(game)) {
        continue;
      }
      const { homeTeam, awayTeam, philliesSide, opponentSide, philliesAreHome } = normalizeGameContext(game, teamId);

      games.push({
        gameDate: game.gameDate,
        dateLabel: safeFormatShortDate(game.gameDate),
        shortDate: safeFormatMonthDay(game.gameDate),
        timeLabel: safeFormatGameTime(game.gameDate),
        // Orient from the Phillies' perspective: "PHI vs NYM" at home,
        // "PHI @ NYM" on the road. Leading with the opponent and a bare "vs"
        // read as a home game even when the Phillies are the visitors.
        matchup: philliesAreHome
          ? `${philliesSide.team.abbreviation} vs ${opponentSide.team.abbreviation}`
          : `${philliesSide.team.abbreviation} @ ${opponentSide.team.abbreviation}`,
        opponentAbbr: opponentSide.team.abbreviation,
        homePitcher: philliesSide.probablePitcher?.fullName ?? "TBD",
        homePitcherId: philliesSide.probablePitcher?.id ?? null,
        awayPitcher: opponentSide.probablePitcher?.fullName ?? "TBD",
        broadcast: extractBroadcast(game, "TV", philliesAreHome ? "home" : "away"),
        venue: game.venue?.name ?? "TBD",
      });
    }
  }

  return games.sort((left, right) => left.gameDate.localeCompare(right.gameDate));
}

function extractKeyPerformers(boxscore, fallback) {
  const players = Object.values(boxscore?.teams?.home?.players ?? {})
    .concat(Object.values(boxscore?.teams?.away?.players ?? {}));

  const performers = players
    .map((player) => buildPerformerLine(player))
    .filter(Boolean);

  // Prefer the best two hitters and two pitchers so the recap card
  // shows a balanced view instead of five batters or five arms.
  const hitters = performers
    .filter((performer) => performer.role === "hitter")
    .sort((left, right) => right.score - left.score)
    .slice(0, 3);
  const pitchers = performers
    .filter((performer) => performer.role === "pitcher")
    .sort((left, right) => right.score - left.score)
    .slice(0, 2);

  const chosen = pitchers.concat(hitters).slice(0, 5);
  if (!chosen.length) {
    return [];
  }

  return chosen.map(({ score: _score, role: _role, ...performer }) => performer);
}

function buildPerformerLine(player) {
  if (!player?.person?.fullName) {
    return null;
  }

  const batting = player.stats?.batting ?? {};
  const pitching = player.stats?.pitching ?? {};
  const position = player.position?.abbreviation ?? "";
  const isPitcher = Boolean(pitching.inningsPitched) || position === "P";

  if (isPitcher) {
    if (!pitching.inningsPitched) {
      return null;
    }
    const parts = [`${pitching.inningsPitched} IP`];
    if (pitching.hits != null) parts.push(`${pitching.hits} H`);
    if (pitching.earnedRuns != null) parts.push(`${pitching.earnedRuns} ER`);
    if (pitching.strikeOuts != null) parts.push(`${pitching.strikeOuts} K`);
    return {
      role: "pitcher",
      score: (Number(pitching.strikeOuts) || 0) + (Number(pitching.inningsPitched) || 0) * 2 - (Number(pitching.earnedRuns) || 0),
      name: player.person.fullName,
      position: position || "P",
      line: parts.join(", "),
      note: player.seasonStats?.pitching?.era ? `ERA ${player.seasonStats.pitching.era}` : "Live boxscore performer",
    };
  }

  if (!batting.atBats && !batting.homeRuns && !batting.rbi) {
    return null;
  }

  const parts = [];
  if (batting.atBats) parts.push(`${batting.hits ?? 0}-for-${batting.atBats}`);
  if (batting.homeRuns) parts.push(`${batting.homeRuns} HR`);
  if (batting.rbi) parts.push(`${batting.rbi} RBI`);
  if (batting.runs) parts.push(`${batting.runs} R`);
  if (batting.stolenBases) parts.push(`${batting.stolenBases} SB`);

  return {
    role: "hitter",
    score: (Number(batting.hits) || 0) * 2 + (Number(batting.homeRuns) || 0) * 5 + (Number(batting.rbi) || 0),
    name: player.person.fullName,
    position: position || "DH",
    line: parts.join(", "),
    note: player.seasonStats?.batting?.avg ? `AVG ${player.seasonStats.batting.avg}` : "Live boxscore performer",
  };
}

function buildRecapPreview(game, boxscore, fallback) {
  if (!isFinalGame(game)) {
    return fallback;
  }

  const { homeEntry, awayEntry } = normalizeGameContext(game);
  const winner = pickWinnerAbbr(homeEntry, awayEntry);
  const loser = winner === homeEntry.team.abbreviation ? awayEntry.team.abbreviation : homeEntry.team.abbreviation;
  const scores = [Number(homeEntry.score), Number(awayEntry.score)].filter(Number.isFinite);
  const winningScore = scores.length === 2 ? Math.max(...scores) : "\u2014";
  const losingScore = scores.length === 2 ? Math.min(...scores) : "\u2014";
  const firstPerformer = extractKeyPerformers(boxscore, [])[0];
  return firstPerformer
    ? `${winner} ${winningScore}, ${loser} ${losingScore} · ${firstPerformer.name} · ${firstPerformer.line}`
    : `${winner} ${winningScore}, ${loser} ${losingScore}`;
}

function buildRecapSummaryLine(game, teamId) {
  const { philliesSide, opponentSide } = normalizeGameContext(game, teamId);
  return `${philliesSide.team.abbreviation} ${formatScore(philliesSide.score)}, ${opponentSide.team.abbreviation} ${formatScore(opponentSide.score)}.`;
}

function validateCrawlPayload(data) {
  const requiredSections = [
    "game_status",
    "lineup",
    "recap",
    "roster",
    "injury_report",
    "farm_system",
    "preview",
  ];

  if (!data.meta || !data.record || !data.ticker || !data.sections || !data.hero) {
    throw new Error("Missing one of the required top-level keys: meta, record, hero, ticker, sections.");
  }

  if (!data.meta.status || !Array.isArray(data.meta.status.source_notes)) {
    throw new Error("Missing meta.status or source notes.");
  }

  if (!Array.isArray(data.hero.cards) || !Array.isArray(data.hero.bullets)) {
    throw new Error("Hero cards and bullets must be arrays.");
  }

  if (!data.hero.headline || !data.hero.label) {
    throw new Error("Hero headline and label are required.");
  }

  for (const sectionKey of requiredSections) {
    if (!data.sections[sectionKey]) {
      throw new Error(`Missing section: ${sectionKey}`);
    }
  }

  if (!data.meta.off_day && (!data.sections.game_status.content.starters.home.name || !data.sections.game_status.content.starters.away.name)) {
    throw new Error("Both starters must be non-null.");
  }

  if (!data.meta.off_day) {
    const lineupContent = data.sections.lineup?.content;
    if (!lineupContent?.starters?.home?.name || !lineupContent?.starters?.away?.name) {
      throw new Error("Lineup starters must be non-null.");
    }

    const homeOrder = lineupContent.batting_order?.home;
    const awayOrder = lineupContent.batting_order?.away;
    if (!Array.isArray(homeOrder) || homeOrder.length !== 9 || !Array.isArray(awayOrder) || awayOrder.length !== 9) {
      throw new Error("Lineup batting_order must contain nine entries for each side.");
    }
  }

  if (!Array.isArray(data.sections.injury_report.content.il_entries)) {
    throw new Error("sections.injury_report.content.il_entries must be an array.");
  }

  // Recompute today at validation time to avoid races when the crawl
  // spans midnight ET during a game-window cron run.
  const currentIsoDate = EDITION_ROLLOVER_ENABLED ? getEditionDate(new Date(), EDITION_ROLLOVER_HOUR_ET) : getIsoDate();
  if (data.meta.date !== TODAY && data.meta.date !== currentIsoDate) {
    throw new Error(`meta.date ${data.meta.date} does not match today's date ${currentIsoDate}.`);
  }
}

function inferPositionFromDescription(description) {
  const match = description.match(/\b(C|IF|INF|OF|SS|2B|3B|LF|CF|RF|LHP|RHP|P)\b/i);
  return match?.[1]?.toUpperCase() ?? "OF";
}

function shortTransactionNote(description) {
  return description
    .replace(/^Philadelphia Phillies\s+/i, "")
    .replace(/\s+to a minor league contract\.?$/i, "")
    .replace(/\.$/, "");
}

function extractBroadcast(game, mediaType, preferredHomeAway = "home") {
  const epg = game?.broadcasts ?? game?.content?.media?.epg ?? [];
  const candidates = [];

  for (const item of epg) {
    const itemType = normalizeBroadcastType(item.mediaType ?? item.type);
    const itemTitle = item.title ?? item.name;
    if (itemType === mediaType && itemTitle) {
      candidates.push({ title: itemTitle, homeAway: item.homeAway ?? null });
    }
    for (const content of item.items ?? []) {
      const contentType = normalizeBroadcastType(content.mediaType ?? content.type);
      const contentTitle = content.title ?? content.name;
      if (contentType === mediaType && contentTitle) {
        candidates.push({ title: contentTitle, homeAway: content.homeAway ?? item.homeAway ?? null });
      }
    }
  }

  return candidates.find((candidate) => candidate.homeAway === preferredHomeAway)?.title
    ?? candidates.find((candidate) => candidate.homeAway === "national")?.title
    ?? candidates[0]?.title
    ?? null;
}

function normalizeBroadcastType(value) {
  const normalized = String(value ?? "").toUpperCase();
  if (normalized === "TV") return "TV";
  if (normalized === "RADIO" || normalized === "AM" || normalized === "FM") return "RADIO";
  return normalized;
}

function annotateFreshness(entry, fallbackGeneratedAtIso = null) {
  const source = entry.source === "live" ? "live" : "fallback";
  const lastConfirmed = entry.last_confirmed ?? fallbackGeneratedAtIso ?? null;
  const prefix = source === "live" ? "As of" : "Last confirmed";
  return {
    ...entry,
    source,
    last_confirmed: lastConfirmed,
    freshness_label: buildFreshnessLabel(prefix, lastConfirmed),
  };
}

function writePayload(data) {
  writeFileSync(OUTPUT_FILE, `${JSON.stringify(data, null, 2)}\n`, "utf8");
}

function loadFixture() {
  try {
    return JSON.parse(readFileSync("./phillies-wire-schema.json", "utf8"));
  } catch (schemaError) {
    try {
      const previous = JSON.parse(readFileSync(OUTPUT_FILE, "utf8"));
      console.warn(`[crawl] phillies-wire-schema.json unavailable; using previous payload as fixture fallback: ${schemaError.message}`);
      return previous;
    } catch {
      throw new Error(`Unable to load phillies-wire-schema.json: ${schemaError.message}`);
    }
  }
}

function loadDailyProphet() {
  const path = "./daily-prophet.json";
  if (!existsSync(path)) {
    return [];
  }

  try {
    const items = JSON.parse(readFileSync(path, "utf8"));
    if (!Array.isArray(items)) {
      return [];
    }

    return items
      .filter((item) => item && typeof item.text === "string")
      .map((item) => ({ text: item.text, highlight: item.highlight ?? false }));
  } catch {
    return [];
  }
}

// Overrides are editorial copy, so the per-string cap needs to fit a
// short paragraph. 2000 characters covers the longest legitimate
// narrative block we've shipped and still clamps runaway payloads.
const OVERRIDE_MAX_FIELD_LENGTH = 2000;

const OVERRIDE_MAX_FILE_BYTES = 50_000;

function loadOverrides(date) {
  const path = `./overrides/${date}.json`;
  if (!existsSync(path)) {
    return null;
  }

  try {
    // Check file size BEFORE reading. A 50 MB crafted override would
    // exhaust heap during readFileSync before the existing post-read
    // length check could fire. statSync is O(1) and doesn't touch data.
    const { size } = statSync(path);
    if (size > OVERRIDE_MAX_FILE_BYTES) {
      console.warn(`[crawl] override file ${path} is suspiciously large (${size} bytes); ignoring it.`);
      return null;
    }

    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw);
    return clampOverride(parsed);
  } catch (error) {
    console.warn(`[crawl] override file ${path} could not be loaded; ignoring it: ${error.message}`);
    return null;
  }
}

function clampOverride(value) {
  if (typeof value === "string") {
    return value.length > OVERRIDE_MAX_FIELD_LENGTH
      ? `${value.slice(0, OVERRIDE_MAX_FIELD_LENGTH - 1)}\u2026`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => clampOverride(item));
  }
  if (value && typeof value === "object") {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = clampOverride(item);
    }
    return output;
  }
  return value;
}

function stripHeroOverride(overrides) {
  if (!overrides) {
    return null;
  }

  const clone = cloneJson(overrides);
  delete clone.hero;
  return clone;
}

function applyOverrides(target, overrides) {
  if (!overrides) {
    return target;
  }

  return deepMerge(target, overrides);
}

const DELETE_SENTINEL = "__delete__";

function deepMerge(target, source) {
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return source == null ? target : source;
  }

  const output = target && typeof target === "object" && !Array.isArray(target) ? target : {};
  for (const key of Object.keys(source)) {
    const sourceValue = source[key];

    // Sentinel string "__delete__" removes the key entirely from the
    // merged output — use for retracting fixture fields via overrides.
    if (sourceValue === DELETE_SENTINEL) {
      delete output[key];
      continue;
    }

    if (Array.isArray(sourceValue)) {
      output[key] = cloneJson(sourceValue);
      continue;
    }

    if (sourceValue && typeof sourceValue === "object") {
      output[key] = deepMerge(output[key], sourceValue);
      continue;
    }

    output[key] = sourceValue;
  }

  return output;
}

function fail(error) {
  // Append rather than overwrite so a second failure keeps the first's
  // evidence available to the diagnostics artifact.
  const message = `[${new Date().toISOString()}] ${error.stack ?? error.message}\n`;
  appendFileSync(ERROR_LOG, message, "utf8");
  console.error(error.message);
  process.exit(1);
}

function cloneJson(value) {
  return JSON.parse(JSON.stringify(value));
}

function dedupeStrings(values) {
  return Array.from(new Set(values.filter(Boolean)));
}

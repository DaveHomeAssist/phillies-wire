// Phillies Wire — single source of truth for hardcoded constants
// Import from here instead of inlining new string literals.

export const TEAM_ID = 143;

export const VENUE = {
  name: "Citizens Bank Park",
  lat: 39.906,
  lon: -75.166,
};

export const MLB_API_BASE = "https://statsapi.mlb.com/api/v1";

export function buildWeatherUrl(lat = VENUE.lat, lon = VENUE.lon) {
  return `https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,wind_speed_10m,wind_gusts_10m,weather_code&temperature_unit=fahrenheit&wind_speed_unit=mph`;
}

// Default forecast is the home park (Citizens Bank Park). Road games resolve
// the actual game venue's coordinates and rebuild this URL at crawl time so
// the hero shows the city the game is played in, not Philadelphia.
export const WEATHER_URL = buildWeatherUrl();

export const SCHEMA_VERSION = "1.2.0";

// Public origin of the published site (CNAME). Every generated absolute URL
// (sitemap, feed, JSON-LD, email links, accuracy report sources, health probe)
// must derive from this one constant. PHILLIES_WIRE_BASE_URL overrides it
// for preview deploys and the post-deploy health check.
export const DEFAULT_SITE_URL = "https://phillieswire.com";
export const SITE_URL = (process.env.PHILLIES_WIRE_BASE_URL?.trim() || DEFAULT_SITE_URL).replace(/\/$/, "");

export const CLAUDE_MODEL = process.env.ENRICH_MODEL?.trim() || "claude-sonnet-4-5";

export const CLAUDE_MAX_TOKENS = Number(process.env.ENRICH_MAX_TOKENS || 4000);

// HTTP fetch timeout for live data sources (MLB / Open-Meteo).
// Kept tight so a stalled endpoint cannot block the cron cycle.
export const FETCH_TIMEOUT_MS = 10_000;

// Email-list signup → the public Buttondown hosted subscribe page. The site
// Subscribe button, the nav link, and the email footer all link here, so to
// change the signup destination (a Notion form, a custom domain, a mailto
// fallback, etc.) swap ONLY this one constant.
export const SUBSCRIBE_ADDRESS = "subscribe@phillieswire.com";
export const SUBSCRIBE_URL = "https://buttondown.com/phillieswire";

// Season phase switch. "offseason" freezes the site on a season-complete
// page: crawl skips game/boxscore/feed-live/weather fetches, enrich and email
// delivery are skipped, the live-feed module is not loaded, and the hero shows
// the final record computed from the canonical schedule. Flip back to
// "regular" before spring training (see HANDOFF.md "Offseason runbook").
// The SEASON_PHASE env var overrides this default (e.g. for a local test).
export const DEFAULT_SEASON_PHASE = "offseason";
export const SEASON_PHASE = (process.env.SEASON_PHASE?.trim() || DEFAULT_SEASON_PHASE).toLowerCase();
export const IS_OFFSEASON = SEASON_PHASE === "offseason";
// Season whose final record the offseason page shows.
export const COMPLETED_SEASON = 2026;

// ---------------------------------------------------------------------------
// 2027 season prep (Dec 2026). Everything below is inert while SEASON_PHASE is
// "offseason"; it switches on with the flip (HANDOFF.md "Flip to 2027").
// ---------------------------------------------------------------------------

// Recognised phases. Anything other than "offseason" runs the in-season
// pipeline; "spring" and "postseason" are labels for the same pipeline.
export const SEASON_PHASES = ["offseason", "spring", "regular", "postseason"];
export const IS_KNOWN_SEASON_PHASE = SEASON_PHASES.includes(SEASON_PHASE);

// 2027 calendar, checked against the MLB Stats API schedule
// (sportId=1, teamId=143, season=2027, gameType=S,R) on 2026-12-06 ET.
export const UPCOMING_SEASON = 2027;
export const SEASON_2027 = {
  spring_opener: { date: "2027-02-19", opponent: "DET", home: false, first_pitch_utc: "2027-02-19T18:05:00Z" },
  spring_finale: { date: "2027-03-22", opponent: "TB", home: true },
  spring_games: 31,
  opening_day: { date: "2027-03-25", opponent: "WSH", home: false, first_pitch_utc: "2027-03-25T20:05:00Z" },
  regular_finale: { date: "2027-09-26", opponent: "WSH", home: true },
  regular_games: 162,
  // Proposed flip date (decision D4): spring mode on, ahead of the Feb 19 opener.
  proposed_flip_date: "2027-02-15",
  // US DST starts Mar 14, 2027: UTC crons shift by an hour that day.
  dst_start: "2027-03-14",
};

// Edition rollover (fix for 2026 incident I-2). A game still running at
// midnight ET used to roll into the next calendar day's edition, so its own
// edition was never finalized. In-season, the edition date is the previous
// ET calendar day until this hour ET, so late West Coast games finalize under
// their own date. Off in the offseason (weekly edition, no games).
export const EDITION_ROLLOVER_HOUR_ET = Number(process.env.EDITION_ROLLOVER_HOUR_ET ?? 5);
export const EDITION_ROLLOVER_ENABLED = envFlag("EDITION_ROLLOVER", !IS_OFFSEASON);

// Fact-check degrade policy (fix for incident I-1 and I-9). When on, racy
// record/standings disagreements publish as "unverified" (listed on the
// accuracy page) instead of blocking every deploy; impossible records,
// pipeline-integrity errors and recap errors still block. Off in the offseason
// so the paused site keeps its exact 2026 behaviour.
export const FACTCHECK_DEGRADE_ENABLED = envFlag("FACTCHECK_DEGRADE", !IS_OFFSEASON);

function envFlag(name, fallback) {
  const raw = process.env[name]?.trim().toLowerCase();
  if (raw === "1" || raw === "true" || raw === "on") return true;
  if (raw === "0" || raw === "false" || raw === "off") return false;
  return fallback;
}

// Pipeline-failure alerts (decision D3): open or update one GitHub issue
// labeled `pipeline-failure` per failure class, close it on recovery. No email
// and no webhook. Off in the offseason; publish.yml is manual-only then.
export const PIPELINE_ALERTS_ENABLED = envFlag("PIPELINE_ALERTS", !IS_OFFSEASON);
export const PIPELINE_ALERT_THRESHOLD = Number(process.env.PIPELINE_ALERT_THRESHOLD ?? 3);

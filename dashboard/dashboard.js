/* ============================================
   PHILLIES WIRE — COMMAND CENTER (client)
   Reads archive.json from the repo root.
   Hydrates hero, activity feed, record, next, key events.
   Anticipates user intent via localStorage + save-data detection.
   ============================================ */

import {
  applyPrefsToDocument,
  readPrefs,
  readSignals,
  writePrefs,
  writeSignals,
} from "../shared/phillies-prefs.mjs";
import { findCurrentOrNextGame } from "../shared/phillies-schedule.mjs";
import { pickUpcomingGame, recordFromSchedule } from "../shared/dashboard-state.mjs";

const ARCHIVE_URL = "../archive.json";
const SCHEDULE_URL = "../data/phillies-2026.json";

let prefs = readPrefs();
let signals = readSignals();

applyPrefsToDocument(prefs);

// Save-data detection — honour slow connections / user intent
const saveDataActive =
  prefs.reducedData === true ||
  (navigator.connection && (
    navigator.connection.saveData === true ||
    ["slow-2g", "2g"].includes(navigator.connection.effectiveType)
  ));
if (saveDataActive) document.documentElement.dataset.saveData = "true";

// First-visit + return-visit signals
signals.visitCount = (signals.visitCount || 0) + 1;
document.documentElement.dataset.visitKind =
  signals.visitCount === 1 ? "first" : "return";

// Persist on unload, not on every tick
window.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") persist();
});
window.addEventListener("beforeunload", persist);

function persist() {
  prefs.lastVisit = new Date().toISOString();
  prefs = writePrefs(prefs);
  signals = writeSignals(signals);
}

const el = (sel, scope = document) => scope.querySelector(sel);
const els = (sel, scope = document) => [...scope.querySelectorAll(sel)];

const slot = (name, scope = document) => el(`[data-slot="${name}"]`, scope);
const setText = (name, text, scope = document) => {
  const node = slot(name, scope);
  if (node) node.textContent = text;
};

function fmtDate(iso) {
  if (!iso) return "—";
  try {
    // Real edition timestamp, shown in the team's time zone.
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "—";
    return `${d.toLocaleString("en-US", {
      timeZone: "America/New_York",
      month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
    })} ET`;
  } catch { return iso; }
}

function fmtDateShort(iso) {
  if (!iso) return "—";
  try {
    const d = new Date(iso + "T00:00:00");
    return d.toLocaleDateString("en-US", { weekday: "short", month: "short", day: "numeric" });
  } catch { return iso; }
}

function parseScore(headline) {
  // "PHI 2, ATL 4." or "PHI 0, ATL 9."
  if (!headline) return null;
  const m = headline.match(/PHI\s+(\d+)\s*,\s*([A-Z]{2,4})\s+(\d+)/i);
  if (!m) return null;
  return { phi: parseInt(m[1], 10), oppAbbr: m[2].toUpperCase(), opp: parseInt(m[3], 10) };
}

const TEAM_NAMES = {
  ATL: "Braves", NYM: "Mets", WSH: "Nationals", MIA: "Marlins",
  CHC: "Cubs", STL: "Cardinals", CIN: "Reds", PIT: "Pirates", MIL: "Brewers",
  LAD: "Dodgers", SF: "Giants", SD: "Padres", COL: "Rockies", ARI: "Diamondbacks",
  NYY: "Yankees", BOS: "Red Sox", TOR: "Blue Jays", BAL: "Orioles", TB: "Rays",
  CLE: "Guardians", CWS: "White Sox", DET: "Tigers", KC: "Royals", MIN: "Twins",
  HOU: "Astros", SEA: "Mariners", TEX: "Rangers", OAK: "Athletics", LAA: "Angels",
};

function teamName(abbr) {
  return TEAM_NAMES[abbr] || abbr || "Opponent";
}

function renderHero(latest) {
  const heroCard = document.querySelector('[data-card="hero"]');
  const status = el(".card-status", heroCard);
  status.textContent = (latest.mode_label || latest.mode || "—");
  status.setAttribute("data-mode", latest.mode || "");

  // Time-aware emphasis — pregame and live get visual weight on hero.
  const stage = heroCard.closest(".stage") || document.body;
  stage.dataset.mode = latest.mode || "unknown";
  heroCard.dataset.emphasis = (latest.mode === "pregame" || latest.mode === "live") ? "true" : "false";
  signals.lastMode = latest.mode;

  const score = parseScore(latest.headline);
  const phiRunsEl = el('[data-slot="phi-runs"]');
  const oppRunsEl = el('[data-slot="opp-runs"]');
  if (score) {
    setText("phi-runs", String(score.phi));
    setText("opp-runs", String(score.opp));
    setText("opp-abbr", score.oppAbbr);
    setText("opp-name", teamName(score.oppAbbr));
    const initial = el('[data-slot="opp-initial"]');
    if (initial) initial.textContent = score.oppAbbr[0];
    if (phiRunsEl) phiRunsEl.removeAttribute("data-empty");
    if (oppRunsEl) oppRunsEl.removeAttribute("data-empty");
  } else {
    const empty = latest.mode === "pregame" ? "—" : "—";
    setText("phi-runs", empty);
    setText("opp-runs", empty);
    setText("opp-abbr", "—");
    setText("opp-name", latest.mode === "pregame" ? "TBD" : "—");
    const initial = el('[data-slot="opp-initial"]');
    if (initial) initial.textContent = "?";
    if (phiRunsEl) phiRunsEl.setAttribute("data-empty", "true");
    if (oppRunsEl) oppRunsEl.setAttribute("data-empty", "true");
  }

  renderHeroState(latest);

  setText("headline", latest.headline || "Latest edition");
  setText("dek", latest.dek || latest.summary || "");
  setText("updated", fmtDate(latest.generated_at || latest.updated_at));
  setText("edition", latest.edition != null ? `Vol. ${latest.volume} Ed. ${latest.edition}` : "—");
}

function renderHeroState(latest) {
  const host = slot("hero-state");
  if (!host) return;
  const mode = latest.mode || "";
  host.setAttribute("data-mode", mode);

  const game = latest.game || {};
  const hero = latest.hero || {};
  const firstPitch = game.first_pitch || hero.first_pitch || hero.time_label;
  const inning = latest.inning_label || hero.inning_label || hero.inning || "";
  const finalBoxLabel = latest.final_label || hero.final_label;

  if (mode === "live") {
    setText("hero-state-label", "Inning");
    setText("hero-state-value", inning || "Live");
  } else if (mode === "pregame") {
    setText("hero-state-label", "First Pitch");
    setText("hero-state-value", firstPitch || "TBD");
  } else if (mode === "final") {
    setText("hero-state-label", "Final");
    setText("hero-state-value", finalBoxLabel || "9 inn");
  } else if (mode === "off_day") {
    setText("hero-state-label", "Off Day");
    setText("hero-state-value", "—");
  } else {
    setText("hero-state-label", (latest.mode_label || "State").toString());
    setText("hero-state-value", "—");
  }
}

function renderNextGame(latest, schedulePayload) {
  const host = slot("next");
  if (!host) return;
  const status = el('[data-card="next"] .card-status');
  const pointer = schedulePayload?.games ? findCurrentOrNextGame(schedulePayload.games, new Date()) : null;
  // Never show a game dated in the past, and never fall back to an old
  // archive pregame entry (that is how "Jun 16" stayed up all offseason).
  const scheduleGame = latest?.mode === "offseason" ? null : pickUpcomingGame(pointer, new Date());
  if (scheduleGame) {
    if (status) status.textContent = "Scheduled";
    host.innerHTML = `
      <p class="next-matchup">${escapeHtml(scheduleGame.title || "Upcoming")}</p>
      <p class="next-meta">${escapeHtml(scheduleGame.date_label || "—")} · ${escapeHtml(scheduleGame.time_label || "—")}</p>
      <p class="next-meta">${escapeHtml(scheduleGame.venue?.name || "")}</p>
      <p class="next-meta"><a href="../schedule/">Open full schedule →</a></p>
    `;
    return;
  }
  const offseason = latest?.mode === "offseason" || (pointer && !pointer.current_game && !pointer.next_game);
  if (status) status.textContent = offseason ? "Offseason" : "TBA";
  host.innerHTML = offseason
    ? `<p class="next-matchup">Offseason</p>
       <p class="next-meta">The next game appears here once the new schedule is published.</p>`
    : `<p class="next-matchup">No upcoming game listed</p>
       <p class="next-meta"><a href="../schedule/">Open full schedule →</a></p>`;
}

function renderRecord(schedulePayload) {
  // Source of truth: the canonical schedule's official league record. Never
  // rebuilt from archive headlines (that undercounted to 67-59). When no
  // trustworthy record exists, show dashes rather than a wrong number.
  const rec = recordFromSchedule(schedulePayload);
  const status = el('[data-card="record"] .card-status');
  const recordCard = el('[data-card="record"]');
  const strip = slot("streak-strip");
  if (!rec) {
    setText("wins", "—");
    setText("losses", "—");
    setText("streak", "—");
    if (status) status.textContent = "Unavailable";
    if (recordCard) recordCard.dataset.streakAlert = "false";
    if (strip) strip.innerHTML = "";
    return;
  }
  setText("wins", String(rec.wins));
  setText("losses", String(rec.losses));
  setText("streak", rec.streak);
  if (status) status.textContent = rec.complete && rec.season ? `${rec.season} final` : `${rec.wins + rec.losses} games`;

  // L3+ streak alert — one-time pulse on mount (not while the season is over).
  if (recordCard) {
    const n = parseInt(rec.streak.slice(1), 10);
    recordCard.dataset.streakAlert = !rec.complete && rec.streak[0] === "L" && n >= 3 ? "true" : "false";
  }

  // Streak strip — last 10 finals, newest → oldest (left → right).
  if (strip) {
    strip.innerHTML = "";
    for (const g of rec.last10) {
      const dot = document.createElement("div");
      dot.className = "streak-dot";
      dot.setAttribute("data-result", g.result);
      dot.setAttribute("title", `${fmtDateShort(g.date)}: PHI ${g.phi} – ${g.oppAbbr} ${g.opp}`);
      strip.appendChild(dot);
    }
  }
}

function renderActivity(entries) {
  const host = slot("activity");
  if (!host) return;
  host.innerHTML = "";
  for (const e of entries.slice(0, 10)) {
    const li = document.createElement("li");
    li.className = "activity-row";
    li.innerHTML = `
      <div class="activity-date">${fmtDateShort(e.date)}</div>
      <div class="activity-main">
        <div class="activity-headline">${escapeHtml(e.headline || "Untitled")}</div>
        <div class="activity-dek">${escapeHtml(e.dek || e.summary || "")}</div>
      </div>
      <span class="activity-mode" data-mode="${e.mode || ""}">${e.mode_label || e.mode || ""}</span>
    `;
    host.appendChild(li);
  }
  if (!entries.length) {
    host.innerHTML = '<li class="activity-empty">No entries yet.</li>';
  }
}

function renderKeyEvents(entries) {
  // Until per-issue highlight data is exposed, surface a digest of the last 5 finals
  // with W/L colour so mixed stretches read at a glance.
  const host = slot("key");
  if (!host) return;
  const finals = entries.filter(e => e.mode === "final").slice(0, 5);
  if (!finals.length) {
    host.innerHTML = '<li class="key-empty">No final-mode entries yet this season.</li>';
    return;
  }
  host.innerHTML = "";
  for (const e of finals) {
    const li = document.createElement("li");
    li.className = "key-row";
    const score = parseScore(e.headline);
    const won = score && score.phi > score.opp;
    const result = score ? (won ? "W" : "L") : "·";
    const cls = score ? (won ? "key-win" : "key-loss") : "";
    li.innerHTML = `
      <div class="key-date">${fmtDateShort(e.date)}</div>
      <div class="key-text"><span class="key-badge ${cls}">${result}</span> ${escapeHtml(e.headline || "")} <span class="key-dek">${escapeHtml(e.dek || "")}</span></div>
    `;
    host.appendChild(li);
  }

  // Update the key-status pill with the W/L breakdown so it's obvious when
  // a stretch is lopsided — prevents "filter defaulting to losses" confusion.
  const wins   = finals.filter(e => { const s = parseScore(e.headline); return s && s.phi > s.opp; }).length;
  const losses = finals.length - wins;
  const statusPill = el('[data-slot="key-status"]');
  if (statusPill) statusPill.textContent = `${wins}W · ${losses}L (last ${finals.length})`;
}

function escapeHtml(s) {
  if (s == null) return "";
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderEmptyState(error) {
  setText("headline", "Couldn't load archive.json");
  setText("dek", error && error.message ? error.message : String(error));
  setText("updated", "—");
}

async function fetchIssueData(date) {
  if (!date) return null;
  try {
    const r = await fetch(`../issues/${date}/data.json`, { cache: "no-store" });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; }
}

async function fetchSchedule() {
  try {
    const response = await fetch(SCHEDULE_URL, { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch {
    return null;
  }
}

function renderInjuryReport(issueData) {
  const host = slot("il-entries");
  if (!host) return;
  const entries = issueData?.sections?.injury_report?.content?.il_entries;
  if (!Array.isArray(entries) || !entries.length) {
    host.innerHTML = '<li class="il-empty">No active IL entries.</li>';
    return;
  }
  host.innerHTML = "";
  for (const e of entries.slice(0, 5)) {
    const li = document.createElement("li");
    li.className = "il-row";
    li.innerHTML = `
      <div class="il-head">
        <div><span class="il-name">${escapeHtml(e.name || "Unknown")}</span> <span class="il-pos">${escapeHtml(e.position || "")}</span></div>
        <span class="il-badge">${escapeHtml(e.il_type || "IL")}</span>
      </div>
      <div class="il-meta">${escapeHtml(e.injury || "")}</div>
      ${e.status_note ? `<div class="il-meta">${escapeHtml(e.status_note)}</div>` : ""}
      ${e.target_return ? `<div class="il-return">Target return: ${escapeHtml(e.target_return)}</div>` : ""}
    `;
    host.appendChild(li);
  }
  const statusPill = el('[data-slot="health-status"]');
  if (statusPill) statusPill.textContent = `${entries.length} on IL`;
}

function renderLineup(issueData) {
  const card = el('[data-card="lineup"]');
  if (!card) return;
  const mode = issueData?.meta?.status?.mode || issueData?.hero?.mode;
  const content = issueData?.sections?.lineup?.content;
  const order = content?.batting_order?.home;
  const starter = content?.starters?.home;

  // Show only when lineup is relevant (pregame + live) and we have data.
  if (!content || !Array.isArray(order) || !order.length || (mode !== "pregame" && mode !== "live")) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  setText("lineup-status", content.mode_label || "Posted");

  const starterHost = slot("lineup-starter");
  if (starterHost) {
    starterHost.innerHTML = starter
      ? `
        <div>
          <div class="lineup-starter-label">Starter</div>
          <div class="lineup-starter-name">${escapeHtml(starter.name || "TBD")}</div>
        </div>
        <div class="lineup-starter-hand">${escapeHtml(starter.hand ? `Throws ${starter.hand}HP` : "")}</div>
      `
      : "";
  }

  const orderHost = slot("lineup-order");
  if (orderHost) {
    orderHost.innerHTML = "";
    for (const p of order) {
      const li = document.createElement("li");
      li.className = "lineup-row";
      li.innerHTML = `
        <div class="lineup-slot">${Number.isFinite(p.slot) ? p.slot : "·"}</div>
        <div class="lineup-name">${escapeHtml(p.name || "TBD")}</div>
        <div class="lineup-pos">${escapeHtml(p.position || "")} ${p.bats ? `· ${escapeHtml(p.bats)}` : ""}</div>
      `;
      orderHost.appendChild(li);
    }
  }
}

function renderHeroDirection(issueData) {
  // Flip scorehero to PHI-home when the game is at Citizens Bank Park.
  // Preference order:
  //   1. venue_is_home (explicit flag from enrich.mjs)
  //   2. starters.phi.name === starters.home.name (structural match)
  //   3. headline / matchup text: "@ Phillies" / "vs Phillies"
  //   4. default "away" (PHI on the left — current behavior)
  const score = document.querySelector('.hero-score');
  if (!score) return;

  const gs = issueData?.sections?.game_status?.content;
  let side = null;

  if (gs?.venue_is_home === true)  side = "home";
  if (gs?.venue_is_home === false) side = "away";

  if (!side && gs?.starters?.phi?.name && gs?.starters?.home?.name) {
    side = gs.starters.phi.name === gs.starters.home.name ? "home" : "away";
  }

  if (!side) {
    const text = `${issueData?.hero?.headline || ""} ${gs?.matchup || ""}`.toLowerCase();
    if (/@\s*phil/.test(text) || /\bvs\s+phil/.test(text)) side = "home";
    else if (/\bphil[^@]*@/.test(text)) side = "away";
  }

  score.setAttribute("data-phi-side", side || "away");
}

function renderPlayerFocus(issueData) {
  const card = el('[data-card="focus"]');
  if (!card) return;
  const next = issueData?.next_game;
  const starter = issueData?.sections?.lineup?.content?.starters?.home || issueData?.sections?.game_status?.content?.starters?.home;

  if (!starter?.name && !next?.matchup) {
    card.hidden = true;
    return;
  }
  card.hidden = false;

  const host = slot("focus");
  if (!host) return;
  const matchup = next?.matchup || issueData?.sections?.game_status?.content?.matchup || "";
  const firstPitch = next?.time || issueData?.sections?.game_status?.content?.first_pitch || "";
  const venue = next?.venue || issueData?.sections?.game_status?.content?.venue || "";

  host.innerHTML = `
    <div class="focus-role">PHI Starter</div>
    <div class="focus-name">${escapeHtml(starter?.name || "TBD")}</div>
    <div class="focus-matchup">${escapeHtml(matchup)}</div>
    ${firstPitch ? `<div class="focus-line"><span class="focus-label">First Pitch</span><span class="focus-value">${escapeHtml(firstPitch)}</span></div>` : ""}
    ${venue      ? `<div class="focus-line"><span class="focus-label">Venue</span><span class="focus-value">${escapeHtml(venue)}</span></div>` : ""}
    ${starter?.hand ? `<div class="focus-line"><span class="focus-label">Handedness</span><span class="focus-value">${escapeHtml(starter.hand + "HP")}</span></div>` : ""}
  `;
}

async function init() {
  try {
    const [res, schedulePayload] = await Promise.all([
      fetch(ARCHIVE_URL, { cache: "no-store" }),
      fetchSchedule(),
    ]);
    if (!res.ok) throw new Error(`archive.json HTTP ${res.status}`);
    const archive = await res.json();
    const entries = Array.isArray(archive.entries) ? archive.entries : [];
    if (!entries.length) {
      renderEmptyState(new Error("archive.json has no entries"));
      return;
    }
    renderHero(entries[0]);
    renderNextGame(entries[0], schedulePayload);
    renderRecord(schedulePayload);
    renderActivity(entries);
    renderKeyEvents(entries);

    // Per-issue data.json (schema 1.3.0) — graceful fallback if not yet deployed.
    const issueData = await fetchIssueData(entries[0].date);
    if (issueData) {
      renderHeroDirection(issueData);
      renderInjuryReport(issueData);
      renderLineup(issueData);
      renderPlayerFocus(issueData);
    }
  } catch (e) {
    console.error(e);
    renderEmptyState(e);
  }
}

init();

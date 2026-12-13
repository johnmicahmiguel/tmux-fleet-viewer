// tmux fleet viewer page.
// Live data arrives over one SSE stream (/api/stream) as diffs of tiles.
// Pane previews arrive as HTML that the server already escaped (see src/ansi.ts).
// Every other value goes in with textContent.
// The page is read-only: it sends GET requests only and has no control that
// changes tmux or any process.
"use strict";

const POLL_MS = 2000; // detail view refresh
const STALE_MS = 6000;

const fleetEl = document.getElementById("fleet");
const finishedEl = document.getElementById("finished");
const finishedListEl = document.getElementById("finished-list");
const summaryEl = document.getElementById("summary");
const freshEl = document.getElementById("fresh");
const dialog = document.getElementById("detail");
const usageEl = document.getElementById("usage");
const portsEl = document.getElementById("ports");

let lastOk = 0;
let detailPane = null;
let detailTimer = null;
let needsYou = false;
const PREVIEW_STALE_MS = 30000;

// Tiles by key (session id plus creation time), kept in step with the SSE diffs.
const tiles = new Map();
let meta = { tmuxRunning: true, error: null, sessionCount: 0 };

// Which grouped sections are open (closed by default), kept across reloads.
function pageStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}
const liveOpen = FleetCollapse.create("live", pageStorage());
const portsOpenState = FleetCollapse.create("ports", pageStorage());

// Re-rendering replaces the sections; keep keyboard focus on the same control.
function focusedControl(root) {
  const a = document.activeElement;
  if (!a || !root.contains(a)) return null;
  return a.dataset.groupKey !== undefined ? { group: a.dataset.groupKey } : a.id ? { id: a.id } : null;
}
function restoreFocus(root, f) {
  if (!f) return;
  const target = f.id ? document.getElementById(f.id) : [...root.querySelectorAll("[data-group-key]")].find((x) => x.dataset.groupKey === f.group);
  if (target) target.focus({ preventScroll: true });
}

function toggleAllButton(id, keys, store, rerender) {
  const all = store.allOpen(keys);
  const b = el("button", "filter toggle-all", all ? "Collapse all" : "Expand all");
  b.type = "button";
  b.id = id;
  b.addEventListener("click", () => {
    store.setAll(keys, !all);
    rerender();
  });
  return b;
}
let source = null;

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined && text !== null) e.textContent = String(text);
  return e;
}

function ago(unixSeconds) {
  if (!unixSeconds) return "";
  const s = Math.max(0, Math.round(Date.now() / 1000 - unixSeconds));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function screenEl(html) {
  const screen = el("pre", "screen");
  const inner = el("div");
  inner.innerHTML = html; // escaped on the server
  screen.append(inner);
  return screen;
}

function tileHead(t) {
  const head = el("div", "tile-head");
  const when = el("span", "when", ago(t.activity));
  when.dataset.activity = String(t.activity);
  head.append(el("span", "name", t.session), el("span", `badge ${t.status}`, t.status), when);
  return head;
}

function waitedFor(ms) {
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
}

function renderTile(t) {
  const tile = el("button", `tile ${t.status}`);
  tile.type = "button";
  tile.title = `${t.session} (${t.source}: ${t.reason})`;
  const sub = [];
  if (t.status === "waiting" && t.waitingSince) {
    const w = el("span", "waited", `waiting ${waitedFor(t.waitingSince)}`);
    w.dataset.since = String(t.waitingSince);
    sub.push(w);
  }
  sub.push(t.kind === "claude" ? "claude" : t.command);
  if (t.panes > 1) sub.push(`${t.panes} panes`);
  if (t.run) sub.push(t.run.branch, t.run.status);
  if (needsYou && t.conductor) sub.push(t.conductor);
  const subEl = el("div", "tile-sub");
  sub.filter(Boolean).forEach((part, i) => {
    if (i > 0) subEl.append("  ·  ");
    subEl.append(part);
  });
  const shot = screenEl(t.html);
  const staleLabel = el("span", "preview-age");
  shot.append(staleLabel);
  tile.dataset.captured = String(t.capturedAt || 0);
  tile.append(tileHead(t), subEl, shot);
  tile.addEventListener("click", () => openDetail(t.paneId));
  return tile;
}

function liveTiles() {
  return [...tiles.values()].filter((t) => !t.finished);
}

function finishedTiles() {
  return [...tiles.values()].filter((t) => t.finished).sort((a, b) => a.session.localeCompare(b.session));
}

function groupsOf(list) {
  const order = { waiting: 0, working: 1, unknown: 2, idle: 3 };
  const groups = new Map();
  for (const t of list) {
    const k = t.conductor ?? "";
    if (!groups.has(k)) groups.set(k, { conductor: t.conductor, project: t.project, tiles: [] });
    groups.get(k).tiles.push(t);
  }
  const out = [...groups.values()];
  for (const g of out) g.tiles.sort((a, b) => order[a.status] - order[b.status] || a.session.localeCompare(b.session));
  out.sort((a, b) => (a.conductor === null ? 1 : b.conductor === null ? -1 : a.conductor.localeCompare(b.conductor)));
  return out;
}

function renderSummary() {
  const counts = { waiting: 0, working: 0, idle: 0, unknown: 0 };
  const live = liveTiles();
  for (const t of live) counts[t.status]++;
  summaryEl.replaceChildren(
    el("span", null, `${live.length} live`),
    el("span", null, `${counts.waiting} waiting`),
    el("span", null, `${counts.working} working`),
    el("span", null, `${counts.idle} idle`),
    el("span", null, `${counts.unknown} unknown`),
  );
  document.getElementById("finished-count").textContent = String(finishedTiles().length);
}

function renderNeedsYou(live) {
  const waiting = live.filter((t) => t.status === "waiting").sort((a, b) => (a.waitingSince ?? 0) - (b.waitingSince ?? 0));
  if (waiting.length === 0) {
    fleetEl.replaceChildren(el("p", "empty", "Nothing waits for you."));
    return;
  }
  const grid = el("div", "grid");
  for (const t of waiting) grid.append(renderTile(t));
  const section = el("section", "group");
  section.append(el("h2", null, "Waiting for you, longest first"), grid);
  fleetEl.replaceChildren(section);
}

function renderLive() {
  const live = liveTiles();
  document.getElementById("needs-count").textContent = String(live.filter((t) => t.status === "waiting").length);
  if (meta.error) {
    fleetEl.replaceChildren(el("p", "empty", `tmux error: ${meta.error}`));
    return;
  }
  if (!meta.tmuxRunning || tiles.size === 0) {
    fleetEl.replaceChildren(firstRun(meta.tmuxRunning));
    return;
  }
  if (needsYou) return renderNeedsYou(live);
  if (live.length === 0) {
    fleetEl.replaceChildren(el("p", "empty", "Every open session is on the Finished tab."));
    return;
  }
  const focus = focusedControl(fleetEl);
  const groups = groupsOf(live);
  // No groups set up (plain tmux, no runs.md, no prefixes): one open grid,
  // with nothing to fold.
  if (groups.length === 1 && groups[0].conductor === null) {
    const grid = el("div", "grid");
    for (const t of groups[0].tiles) grid.append(renderTile(t));
    const section = el("section", "group");
    if (setupInfo && !setupInfo.configured) {
      const tip = el("p", "setup-tip", "Tip: group these sessions by project, and start the viewer at login, with ");
      tip.append(codeLine("bun run setup"));
      section.append(tip);
    }
    section.append(grid);
    fleetEl.replaceChildren(section);
    return;
  }
  const keys = groups.map(groupKey);
  const frag = document.createDocumentFragment();
  const bar = el("div", "group-bar");
  bar.append(toggleAllButton("live-toggle-all", keys, liveOpen, renderLive));
  frag.append(bar);
  groups.forEach((g, i) => frag.append(liveGroup(g, keys[i], i)));
  fleetEl.replaceChildren(frag);
  restoreFocus(fleetEl, focus);
}

// Setup facts from /api/info (configured, groups, projects), for the hints.
let setupInfo = null;
async function loadInfo() {
  try {
    const res = await fetch("/api/info", { cache: "no-store" });
    if (res.ok) setupInfo = await res.json();
  } catch {
    // the hints are optional
  }
  // Before the first fleet data the skeleton stays.
  if (lastOk) renderLive();
}

function codeLine(text) {
  const c = el("code", "cmd", text);
  return c;
}

// First run: no tmux server, or no sessions. Say what the page will show and
// how to get there, instead of a blank grid.
function firstRun(tmuxRunning) {
  const box = el("section", "first-run");
  box.append(el("h2", null, tmuxRunning ? "No tmux sessions yet" : "Waiting for tmux"));
  box.append(
    el(
      "p",
      null,
      "This page shows every tmux session on this Mac as a tile with its live screen and a status: needs you, working or idle. It only watches: it never types into a pane or closes a session.",
    ),
  );
  const steps = el("ol", "steps");
  const step = (title, cmd, note) => {
    const li = el("li");
    li.append(el("strong", null, title));
    if (cmd) li.append(codeLine(cmd));
    if (note) li.append(el("span", "note", note));
    steps.append(li);
  };
  step("Start a session", "tmux new -s myproject-task", "It shows up here within 2 seconds. Run Claude Code in it to see its status.");
  if (!setupInfo || !setupInfo.configured) {
    step("Set up groups and options (optional)", "bun run setup", "Groups sessions by project, adds a projects list, and can start the viewer at login.");
  } else if (setupInfo.groups === 0) {
    step("Group sessions by project (optional)", "bun run setup", "Pick a groups folder. Without one, all sessions show in one grid.");
  }
  box.append(steps);
  return box;
}

function groupKey(g) {
  return g.conductor ?? "";
}

// One group section (the data field is still called "conductor"). The header
// button opens and closes it, and shows the counts so a closed section still
// tells you what goes on inside.
function liveGroup(g, key, index) {
  const open = liveOpen.isOpen(key);
  const c = FleetCollapse.statusCounts(g.tiles);
  const section = el("section", `group collapsible${open ? " open" : ""}${c.waiting ? " has-waiting" : ""}`);
  const h = el("h2", "group-head");
  const btn = el("button", "group-toggle");
  btn.type = "button";
  btn.dataset.groupKey = key;
  btn.setAttribute("aria-expanded", String(open));
  const gridId = `live-group-${index}`;
  if (open) btn.setAttribute("aria-controls", gridId);
  const name = el("span", "g-name", g.conductor ?? "Other");
  btn.append(svgIcon(["M6 4l4 4-4 4"]), name);
  if (g.project) btn.append(el("span", "proj", g.project));
  btn.append(el("span", "g-count", `${g.tiles.length} ${g.tiles.length === 1 ? "session" : "sessions"}`));
  const stats = el("span", "g-stats");
  const labels = [["waiting", "need you"], ["working", "working"], ["idle", "idle"], ["unknown", "unknown"]];
  for (const [status, word] of labels) {
    if (!c[status]) continue;
    const s = el("span", `g-stat ${status}`);
    s.append(el("span", `dot ${status}`), `${c[status]} ${status === "waiting" && c[status] === 1 ? "needs you" : word}`);
    stats.append(s);
  }
  btn.append(stats);
  btn.addEventListener("click", () => {
    liveOpen.toggle(key);
    renderLive();
  });
  h.append(btn);
  section.append(h);
  if (open) {
    const grid = el("div", "grid");
    grid.id = gridId;
    for (const t of g.tiles) grid.append(renderTile(t));
    section.append(grid);
  }
  return section;
}

function renderFinished() {
  const list = finishedTiles();
  if (list.length === 0) {
    finishedListEl.replaceChildren(el("p", "empty", "No finished sessions are open."));
    return;
  }
  const frag = document.createDocumentFragment();
  for (const t of list) {
    const row = el("article", "finished-row");
    const info = el("div", "finished-info");
    info.append(tileHead(t));
    const dl = el("dl", "meta small");
    const add = (k, v) => v && dl.append(el("dt", null, k), el("dd", null, v));
    add("group", t.conductor ?? "Other");
    add("rule", t.finished.rule === "git" ? "branch merged (git)" : "marked in runs.md");
    add("why", t.finished.detail);
    if (t.run) add("result", t.run.result);
    info.append(dl);
    const shot = screenEl(t.html);
    shot.classList.add("short");
    shot.addEventListener("click", () => openDetail(t.paneId));
    row.append(info, shot);
    frag.append(row);
  }
  finishedListEl.replaceChildren(frag);
}

function render() {
  renderSummary();
  renderLive();
  renderFinished();
}

function applyDiff(d) {
  if (d.full) tiles.clear();
  for (const k of d.remove) tiles.delete(k);
  for (const t of d.upsert) tiles.set(`${t.sessionId}@${t.sessionCreated}`, t);
  meta = { tmuxRunning: d.tmuxRunning, error: d.error, sessionCount: d.sessionCount };
  lastOk = Date.now();
  if (d.full || d.upsert.length || d.remove.length) render();
  if (detailPane) refreshDetailMeta();
}

function updateFresh() {
  // The grid is only rebuilt when data changes, so refresh the "ago" labels here.
  for (const w of document.querySelectorAll(".when[data-activity]")) w.textContent = ago(Number(w.dataset.activity));
  for (const w of document.querySelectorAll(".waited[data-since]")) w.textContent = `waiting ${waitedFor(Number(w.dataset.since))}`;
  // Per-tile freshness: a preview that the server has not captured for a while.
  for (const t of document.querySelectorAll(".tile[data-captured]")) {
    const at = Number(t.dataset.captured);
    const old = at > 0 && Date.now() - at > PREVIEW_STALE_MS;
    t.classList.toggle("stale-preview", old);
    const label = t.querySelector(".preview-age");
    if (label) label.textContent = old ? `preview ${Math.round((Date.now() - at) / 1000)}s old` : "";
  }
  if (!lastOk) {
    freshEl.textContent = "connecting";
    return;
  }
  const age = Date.now() - lastOk;
  const stale = age > STALE_MS;
  freshEl.classList.toggle("stale", stale);
  document.body.classList.toggle("is-stale", stale);
  freshEl.textContent = stale ? `stale, last update ${Math.round(age / 1000)}s ago` : "live";
}

// Some proxies (a Cloudflare quick tunnel, for example) hold back a stream
// until a large amount of data collects. If the stream sends nothing soon
// after it opens, close it and ask for the fleet on a timer instead.
const STREAM_FIRST_EVENT_MS = 6000;
const FLEET_POLL_MS = 2000;
let polling = false;
let pollTimer = null;
let pollBusy = false;
let lastPollBody = "";
let firstEventTimer = null;

function stopStream() {
  clearTimeout(firstEventTimer);
  firstEventTimer = null;
  if (source) source.close();
  source = null;
}

function stopPolling() {
  clearInterval(pollTimer);
  pollTimer = null;
}

async function pollOnce() {
  if (pollBusy) return;
  pollBusy = true;
  try {
    const res = await fetch("/api/fleet", { cache: "no-store" });
    if (!res.ok) return;
    const snap = await res.json();
    const upsert = (snap.groups ?? []).flatMap((g) => g.tiles ?? []);
    const body = JSON.stringify([snap.tmuxRunning, snap.error, snap.sessionCount, upsert]);
    if (body === lastPollBody) {
      lastOk = Date.now();
      return;
    }
    lastPollBody = body;
    applyDiff({ full: true, upsert, remove: [], tmuxRunning: snap.tmuxRunning, error: snap.error, sessionCount: snap.sessionCount });
  } catch {
    // the page shows stale data after a few missed polls
  } finally {
    pollBusy = false;
  }
}

function startPolling() {
  stopStream();
  polling = true;
  stopPolling();
  lastPollBody = "";
  pollOnce();
  pollTimer = setInterval(pollOnce, FLEET_POLL_MS);
}

function connect() {
  if (polling) return startPolling();
  stopStream();
  const es = new EventSource("/api/stream");
  source = es;
  const gotEvent = () => {
    clearTimeout(firstEventTimer);
    firstEventTimer = null;
  };
  firstEventTimer = setTimeout(() => {
    if (source === es) startPolling();
  }, STREAM_FIRST_EVENT_MS);
  es.addEventListener("fleet", (e) => {
    gotEvent();
    applyDiff(JSON.parse(e.data));
  });
  es.addEventListener("tick", () => {
    gotEvent();
    lastOk = Date.now();
  });
  es.addEventListener("error", () => {
    if (source === es && es.readyState === EventSource.CLOSED) {
      stopStream();
      setTimeout(connect, 3000);
    }
  });
}

// ---------------------------------------------------------------------------
// Tabs

let currentTab = "live";
function showTab(name) {
  currentTab = name;
  for (const [tab, panel] of [["live", fleetEl], ["finished", finishedEl], ["usage", usageEl], ["ports", portsEl]]) {
    document.getElementById(`tab-${tab}`).setAttribute("aria-selected", String(tab === name));
    panel.hidden = tab !== name;
  }
  scheduleUsage(name === "usage" ? 0 : null);
  schedulePorts(name === "ports" ? 0 : null);
}
document.getElementById("tab-live").addEventListener("click", () => showTab("live"));
document.getElementById("needs-you").addEventListener("click", (e) => {
  needsYou = !needsYou;
  e.currentTarget.setAttribute("aria-pressed", String(needsYou));
  showTab("live");
  renderLive();
});
document.getElementById("tab-finished").addEventListener("click", () => showTab("finished"));
document.getElementById("tab-usage").addEventListener("click", () => showTab("usage"));
document.getElementById("tab-ports").addEventListener("click", () => showTab("ports"));
document.getElementById("usage-chip").addEventListener("click", () => showTab("usage"));

// ---------------------------------------------------------------------------
// Detail view

function findTile(paneId) {
  for (const t of tiles.values()) if (t.paneId === paneId) return t;
  return null;
}

function renderMeta(t) {
  const metaEl = document.getElementById("detail-meta");
  const rows = [
    ["group", t.conductor ?? "Other"],
    ["project", t.project],
    ["grouped by", t.groupedBy],
    ["command", t.command],
    ["status from", `${t.source}: ${t.reason}`],
    ["size", `${t.width}x${t.height}`],
  ];
  if (t.run) {
    rows.push(["run", t.run.slug], ["branch", t.run.branch], ["run status", t.run.status], ["result", t.run.result], ["updated", t.run.updated]);
  } else {
    rows.push(["runs.md", "no row for this session"]);
  }
  if (t.finished) rows.push(["finished", t.finished.detail]);
  const frag = document.createDocumentFragment();
  for (const [k, v] of rows) {
    if (v === null || v === undefined || v === "") continue;
    frag.append(el("dt", null, k), el("dd", null, v));
  }
  metaEl.replaceChildren(frag);
}

function refreshDetailMeta() {
  const t = findTile(detailPane);
  if (!t) return;
  document.getElementById("detail-title").textContent = t.session;
  const badge = document.getElementById("detail-badge");
  badge.className = `badge ${t.status}`;
  badge.textContent = t.status;
  renderMeta(t);
}

// xterm.js renders the detail view when it is available; else the colored
// HTML view. One instance at most, read-only (no input is ever sent).
let term = null;
let termText = "";
let xtermLoad = null;

function loadXterm() {
  if (xtermLoad) return xtermLoad;
  xtermLoad = new Promise((resolve) => {
    if (window.Terminal) return resolve(true);
    const css = document.createElement("link");
    css.rel = "stylesheet";
    css.href = "/vendor/xterm.css";
    document.head.append(css);
    const js = document.createElement("script");
    js.src = "/vendor/xterm.js";
    js.onload = () => resolve(Boolean(window.Terminal));
    js.onerror = () => resolve(false);
    document.head.append(js);
  });
  return xtermLoad;
}

function makeTerm(cols) {
  const box = document.getElementById("detail-term");
  box.replaceChildren();
  const t = new window.Terminal({
    cols: Math.max(20, Math.min(400, cols || 120)),
    rows: Math.max(10, Math.floor((box.clientHeight || 600) / 17)),
    scrollback: 3000,
    disableStdin: true,
    cursorBlink: false,
    cursorInactiveStyle: "none",
    fontSize: 12,
    fontFamily: 'ui-monospace, "SF Mono", Menlo, monospace',
    theme: { background: "#0b0d10" },
  });
  t.open(box);
  return t;
}

async function loadDetail() {
  if (!detailPane) return;
  refreshDetailMeta();
  const screen = document.getElementById("detail-screen");
  try {
    const res = await fetch(`/api/pane?id=${encodeURIComponent(detailPane)}&lines=500`, { cache: "no-store" });
    if (res.status === 404) {
      if (term) term.write("\r\n[this session closed]\r\n");
      screen.textContent = "This session closed.";
      return;
    }
    if (!res.ok) throw new Error(String(res.status));
    const data = await res.json();
    if (term) {
      if (data.text === termText) return;
      const buf = term.buffer.active;
      const atBottom = buf.viewportY >= buf.baseY;
      termText = data.text;
      term.reset();
      term.write(data.text, () => {
        if (atBottom) term.scrollToBottom();
      });
      return;
    }
    const atBottom = screen.scrollTop + screen.clientHeight >= screen.scrollHeight - 20;
    screen.innerHTML = data.html; // escaped on the server
    if (atBottom) screen.scrollTop = screen.scrollHeight;
  } catch {
    // keep the previous text
  }
}

async function openDetail(paneId) {
  detailPane = paneId;
  const screen = document.getElementById("detail-screen");
  const box = document.getElementById("detail-term");
  screen.textContent = "loading";
  dialog.showModal();
  const useXterm = await loadXterm();
  if (detailPane !== paneId) return;
  if (useXterm) {
    screen.hidden = true;
    box.hidden = false;
    const t = findTile(paneId);
    term = makeTerm(t ? t.width : 120);
    termText = "";
  } else {
    screen.hidden = false;
    box.hidden = true;
  }
  await loadDetail();
  if (term) term.scrollToBottom();
  else screen.scrollTop = screen.scrollHeight;
  clearInterval(detailTimer);
  detailTimer = setInterval(() => {
    if (!document.hidden) loadDetail();
  }, POLL_MS);
}

function closeDetail() {
  detailPane = null;
  if (term) {
    term.dispose();
    term = null;
    termText = "";
  }
  clearInterval(detailTimer);
  detailTimer = null;
}

document.getElementById("detail-close").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", closeDetail);
dialog.addEventListener("click", (e) => {
  if (e.target === dialog) dialog.close();
});

// A hidden tab closes its stream, so the server stops polling tmux when no
// visible page is open. Coming back (or waking the Mac) reconnects.
document.addEventListener("visibilitychange", () => {
  if (document.hidden) {
    stopStream();
    stopPolling();
    clearTimeout(usageTimer);
    usageTimer = null;
    clearTimeout(portsTimer);
    portsTimer = null;
  } else {
    connect();
loadInfo();
    scheduleUsage(0);
    if (currentTab === "ports") schedulePorts(0);
  }
});
window.addEventListener("online", connect);
setInterval(updateFresh, 1000);
connect();

// ---------------------------------------------------------------------------
// Usage panel. Read-only: GET /api/usage, every 30 s while the Usage tab is
// open and every 60 s otherwise (for the header chip), never while the page
// is hidden. The server scans the local Claude Code logs at most once per
// interval itself. Every number is an estimate (see the notes at the bottom).

const USAGE_OPEN_MS = 30000;
const USAGE_BACKGROUND_MS = 60000;
let usageTimer = null;
let usageBusy = false;
let usageData = null;

function scheduleUsage(delay) {
  clearTimeout(usageTimer);
  usageTimer = null;
  if (document.hidden) return;
  const ms = delay ?? (currentTab === "usage" ? USAGE_OPEN_MS : USAGE_BACKGROUND_MS);
  usageTimer = setTimeout(loadUsage, ms);
}

async function loadUsage() {
  if (usageBusy) return;
  usageBusy = true;
  try {
    const res = await fetch("/api/usage", { cache: "no-store" });
    if (res.ok) {
      usageData = await res.json();
      renderUsage();
    } else if (res.status === 404) {
      usageData = null;
      usageEl.querySelector("#usage-body").replaceChildren(el("p", "empty", "The usage panel is off on this server."));
      document.getElementById("usage-chip").hidden = true;
      return; // no more polling
    } else if (!usageData) {
      usageEl.querySelector("#usage-body").replaceChildren(el("p", "empty", "Could not read the Claude usage logs. Trying again soon."));
    }
  } catch {
    // keep the last data; try again on the next timer
  } finally {
    usageBusy = false;
  }
  scheduleUsage(null);
}

function money(v) {
  if (v === null || v === undefined) return "n/a";
  if (v >= 1000) return `$${(v / 1000).toFixed(1)}k`;
  if (v >= 100) return `$${Math.round(v)}`;
  return `$${v.toFixed(2)}`;
}

function tok(n) {
  if (!n) return "0";
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`;
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

function clock(ms) {
  return new Date(ms).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
}

function dayLabel(date) {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString([], { weekday: "short", month: "short", day: "numeric" });
}

function until(ms) {
  const s = Math.max(0, Math.round((ms - Date.now()) / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function card(title, big, lines, extra) {
  const c = el("article", "u-card");
  c.append(el("h3", null, title), el("p", "u-big", big));
  for (const l of lines) if (l) c.append(el("p", "u-line", l));
  if (extra) c.append(extra);
  return c;
}

function meter(fraction, label) {
  const wrap = el("div", "u-meter");
  wrap.setAttribute("role", "meter");
  wrap.setAttribute("aria-label", label);
  wrap.setAttribute("aria-valuemin", "0");
  wrap.setAttribute("aria-valuemax", "100");
  const pct = Math.round(Math.min(fraction, 1.5) * 100);
  wrap.setAttribute("aria-valuenow", String(pct));
  const bar = el("div", "u-fill");
  bar.style.width = `${Math.min(100, pct)}%`;
  if (fraction >= 0.9) bar.classList.add("hot");
  wrap.append(bar);
  return wrap;
}

function table(headers, rows, optional = []) {
  const box = el("div", "u-scroll");
  const t = el("table", "u-table");
  const thead = el("thead");
  const hr = el("tr");
  headers.forEach((h, i) => {
    const th = el("th", [i > 0 ? "num" : null, optional.includes(i) ? "opt" : null].filter(Boolean).join(" ") || null, h);
    th.scope = "col";
    hr.append(th);
  });
  thead.append(hr);
  const tbody = el("tbody");
  for (const r of rows) {
    const tr = el("tr");
    r.forEach((v, i) => {
      const cls = [i > 0 ? "num" : null, optional.includes(i) ? "opt" : null].filter(Boolean).join(" ");
      const td = el("td", cls || null);
      if (v instanceof Node) td.append(v);
      else td.textContent = v;
      tr.append(td);
    });
    tbody.append(tr);
  }
  t.append(thead, tbody);
  box.append(t);
  return box;
}

function costCell(t) {
  const span = el("span", null, t.calls ? money(t.cost) : "");
  if (t.calls) span.title = `${tok(t.tokens)} tokens, ${t.calls} replies`;
  return span;
}

function renderChip(d) {
  const chip = document.getElementById("usage-chip");
  chip.hidden = false;
  chip.title = "Claude usage in the current 5 hour window (estimate)";
  const w = d.window;
  if (!w.active) {
    chip.textContent = "5h: idle";
    chip.classList.remove("hot");
    return;
  }
  const pct = w.ofPeak !== null ? ` · ${Math.round(w.ofPeak * 100)}% of peak` : "";
  chip.textContent = `5h ${money(w.totals.cost)}${pct}`;
  chip.classList.toggle("hot", (w.ofPeak ?? 0) >= 0.9);
}

function renderUsage() {
  const d = usageData;
  if (!d) return;
  renderChip(d);
  const body = el("div");
  const w = d.window;

  // Cards: current window, week, today.
  const cards = el("section", "u-cards");
  if (w.active) {
    const lines = [
      `${tok(w.totals.tokens)} tokens, ${w.totals.calls} replies`,
      `Started ${clock(w.start)}, resets about ${clock(w.resetAt)} (in ${until(w.resetAt)})`,
      w.projected !== null ? `At this pace: ${money(w.projected)} by the reset` : null,
    ];
    let m = null;
    if (w.peak && w.ofPeak !== null) {
      m = el("div", "u-meter-wrap");
      m.append(meter(w.ofPeak, "Share of your biggest 5 hour window in the last 7 days"));
      m.append(el("p", "u-line", `${Math.round(w.ofPeak * 100)}% of your 7-day peak window (${money(w.peak.cost)}, ${dayLabel(dateOf(w.peak.start))} ${clock(w.peak.start)})`));
    }
    cards.append(card("Current 5 hour window", money(w.totals.cost), lines, m));
  } else {
    cards.append(card("Current 5 hour window", "Idle", ["No Claude replies in the last 5 hours. A new window starts with the next reply."], null));
  }
  const wk = d.week;
  const weekTitle = wk.mode === "anchored" ? `This week (since ${dayLabel(dateOf(wk.start))} ${clock(wk.start)})` : "Last 7 days";
  const prevPct = wk.previous.cost > 0 ? Math.round(((wk.totals.cost - wk.previous.cost) / wk.previous.cost) * 100) : null;
  cards.append(
    card(weekTitle, money(wk.totals.cost), [
      `${tok(wk.totals.tokens)} tokens, ${wk.totals.calls} replies, ${wk.windows} windows`,
      prevPct !== null ? `${prevPct >= 0 ? "+" : ""}${prevPct}% against the 7 days before (${money(wk.previous.cost)})` : null,
      wk.resetAt ? `Resets ${dayLabel(dateOf(wk.resetAt))} ${clock(wk.resetAt)}` : "Weekly reset time is not in the local logs (rolling 7 days)",
    ]),
  );
  const today = d.days[0];
  cards.append(
    card("Today", money(today.cost), [
      `${tok(today.tokens)} tokens, ${today.calls} replies`,
      `Output ${tok(today.output)}, cache read ${tok(today.cacheRead)}, cache write ${tok(today.cacheWrite)}`,
    ]),
  );
  body.append(cards);

  const winHead = "5h window";

  // Per day bars.
  const days = el("section", "u-section");
  days.append(el("h2", null, "Per day (estimated API cost)"));
  const max = Math.max(...d.days.map((x) => x.cost), 0.01);
  const list = el("ol", "u-days");
  for (const x of d.days) {
    const li = el("li");
    const bar = el("span", "u-bar");
    const fill = el("span", "u-fill");
    fill.style.width = `${(x.cost / max) * 100}%`;
    bar.append(fill);
    li.append(el("span", "u-date", dayLabel(x.date)), bar, el("span", "u-cost", x.calls ? money(x.cost) : "-"), el("span", "u-tok", x.calls ? tok(x.tokens) : ""));
    list.append(li);
  }
  days.append(list);
  body.append(days);

  // Live tmux sessions.
  const live = el("section", "u-section");
  live.append(el("h2", null, "Live tmux sessions running Claude"));
  if (d.sessions.length === 0) {
    live.append(el("p", "hint", "No live Claude panes found in tmux right now."));
  } else {
    live.append(
      table(
        ["Session", winHead, "Today", "7 days", "Model", "Matched by"],
        d.sessions.map((s) => {
          const name = el("span", "u-name", s.session);
          if (s.conductor) name.title = `group ${s.conductor}`;
          return [name, costCell(s.window), costCell(s.today), costCell(s.week), s.model ?? "", s.via === "none" ? "no transcript found" : s.via];
        }),
        [3, 4, 5],
      ),
    );
  }
  body.append(live);

  // By group or folder.
  const groups = el("section", "u-section");
  groups.append(el("h2", null, "By group or folder (last 7 days)"));
  if (d.groups.length === 0) groups.append(el("p", "hint", "No Claude usage in the last 7 days."));
  else
    groups.append(
      table(
        ["Group or folder", winHead, "Today", "7 days", "Sessions"],
        d.groups.map((g) => [el("span", "u-name", g.label), costCell(g.window), costCell(g.today), costCell(g.week), String(g.sessions)]),
        [4],
      ),
    );
  body.append(groups);

  // Notes and accuracy.
  const notes = el("section", "u-section u-notes");
  notes.append(el("h2", null, "How these numbers are made"));
  const ul = el("ul");
  const add = (t) => ul.append(el("li", null, t));
  add("Read from the Claude Code transcripts on this Mac (~/.claude/projects), read-only. Usage from other computers, claude.ai or the phone app is not here.");
  add("Cost is an estimate at API list prices. A Max plan does not bill per token, so it only shows relative size.");
  add("Plan limits are not in the local logs, so the 5 hour meter compares this window with your own biggest window of the last 7 days. 5 hour windows are estimated the same way ccusage does it.");
  if (d.unknownModels.length) add(`No price known for: ${d.unknownModels.join(", ")} (counted as tokens only).`);
  if (d.estimatedModels.length) add(`Price guessed from the model family for: ${d.estimatedModels.join(", ")}.`);
  if (d.scan) {
    const first = d.firstScan ? `, first scan ${(d.firstScan.ms / 1000).toFixed(1)} s` : "";
    add(`Last scan ${new Date(d.scan.at).toLocaleTimeString()}: ${d.scan.files} transcripts in the last 15 days, ${d.scan.readFiles} with new data, ${d.scan.ms} ms${first}.`);
  }
  notes.append(ul);
  body.append(notes);

  usageEl.querySelector("#usage-body").replaceChildren(body);
}

function dateOf(ms) {
  const x = new Date(ms);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}-${String(x.getDate()).padStart(2, "0")}`;
}

// Start after every declaration above has run.
scheduleUsage(0);

// ---------------------------------------------------------------------------
// Ports panel. Read-only: GET /api/ports every 5 s, only while the Ports tab
// is open and the page is visible. A plain GET, so it works the same with the
// live stream and with the polling fallback (for example over the tunnel).
// Links open http://localhost:<port> in a new tab; the page never connects to
// those ports itself.

const PORTS_MS = 5000;
let portsTimer = null;
let portsBusy = false;
let portsData = null;
let portsOff = false;

function schedulePorts(delay) {
  clearTimeout(portsTimer);
  portsTimer = null;
  if (document.hidden || portsOff || currentTab !== "ports") return;
  portsTimer = setTimeout(loadPorts, delay ?? PORTS_MS);
}

async function loadPorts() {
  if (portsBusy) return;
  portsBusy = true;
  try {
    const res = await fetch("/api/ports", { cache: "no-store" });
    if (res.ok) {
      portsData = await res.json();
      renderPorts();
    } else if (res.status === 404) {
      portsOff = true;
      portsEl.querySelector("#ports-body").replaceChildren(el("p", "empty", "The ports panel is off on this server."));
      return;
    } else if (!portsData) {
      portsEl.querySelector("#ports-body").replaceChildren(el("p", "empty", "Could not list the ports. Trying again soon."));
    }
  } catch {
    // keep the last data; try again on the next timer
  } finally {
    portsBusy = false;
  }
  schedulePorts(null);
}

function uptime(s) {
  if (s === null || s === undefined) return "";
  if (s < 60) return `${s}s`;
  if (s < 3600) return `${Math.floor(s / 60)}m`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m`;
  return `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h`;
}

function svgIcon(paths) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  for (const [k, v] of Object.entries({ width: "14", height: "14", viewBox: "0 0 16 16", fill: "none", stroke: "currentColor", "stroke-width": "1.75", "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) svg.setAttribute(k, v);
  for (const d of paths) {
    const p = document.createElementNS(ns, "path");
    p.setAttribute("d", d);
    svg.append(p);
  }
  return svg;
}

function portCell(r) {
  if (!r.url) {
    const s = el("span", "p-port", `:${r.port}`);
    s.title = "Not on localhost: this process listens on a network address only";
    return s;
  }
  const a = el("a", "p-port", `localhost:${r.port}`);
  a.href = r.url;
  a.target = "_blank";
  a.rel = "noopener noreferrer";
  a.title = `Open ${r.url} in a new tab`;
  a.append(svgIcon(["M5 11l6-6", "M6 5h5v5"]));
  return a;
}

function portRow(r) {
  const li = el("li", "p-row");
  const addr = el("span", "p-addr");
  addr.append(el("span", "p-mono", r.addresses.join(", ")));
  if (r.exposed) {
    const lan = el("span", "p-lan", "LAN");
    lan.title = "Exposed on LAN: other devices on your network can reach this port";
    addr.append(lan);
  }
  const proc = el("span", "p-proc");
  proc.append(el("span", "p-name", r.process || "?"), el("span", "p-pid", `pid ${r.pid}`));
  const from = el("span", "p-from");
  if (r.session) from.append(el("span", "p-mono", r.session));
  if (r.conductor) {
    const c = el("span", "p-cond", r.conductor.name);
    c.title = r.conductor.via === "tmux" ? `group ${r.conductor.slug}, from the tmux session` : `group ${r.conductor.slug}, matched by folder`;
    from.append(c);
  }
  if (!r.session && !r.conductor) from.append(el("span", "p-muted", "no tmux session"));
  const cmd = el("span", "p-cmd");
  const line = el("span", "p-mono p-line", r.command);
  line.title = r.command;
  cmd.append(line);
  if (r.cwd) {
    const dir = el("span", "p-dir", r.cwd);
    dir.title = r.cwd;
    cmd.append(dir);
  }
  const up = el("span", "p-up", uptime(r.uptimeS));
  if (r.uptimeS !== null) up.title = "Process uptime";
  li.append(portCell(r), addr, proc, from, up, cmd);
  return li;
}

function portGroup(g) {
  const head = el("span", "p-ghead");
  head.append(el("span", "p-glabel", g.label));
  if (g.path) {
    const p = el("span", "p-gpath", g.path);
    p.title = g.path;
    head.append(p);
  }
  const lan = g.rows.filter((r) => r.exposed).length;
  if (lan) head.append(el("span", "p-glan", `${lan} on LAN`));
  head.append(el("span", "p-gcount", `${g.rows.length} ${g.rows.length === 1 ? "port" : "ports"}`));
  const list = el("ul", "p-rows");
  for (const r of g.rows) list.append(portRow(r));
  // Every group starts folded; what you open stays open (see public/collapse.js).
  const box = el("details", g.other ? "p-group other" : "p-group");
  box.open = portsOpenState.isOpen(g.key);
  box.addEventListener("toggle", () => {
    portsOpenState.set(g.key, box.open);
    const all = document.getElementById("ports-toggle-all");
    if (all) all.textContent = portsOpenState.allOpen(portsData.groups.map((x) => x.key)) ? "Collapse all" : "Expand all";
  });
  const sum = el("summary");
  sum.dataset.groupKey = g.key;
  sum.append(svgIcon(["M6 4l4 4-4 4"]), head);
  if (g.other) sum.append(el("span", "p-hint", "system and unknown processes"));
  box.append(sum, list);
  return box;
}

function renderPorts() {
  const d = portsData;
  if (!d) return;
  const count = document.getElementById("ports-count");
  count.hidden = !d.ok;
  count.textContent = String(d.total);
  const body = el("div");
  const head = el("div", "p-head");
  const exposed = d.groups.reduce((n, g) => n + g.rows.filter((r) => r.exposed).length, 0);
  const parts = [`${d.total} listening ${d.total === 1 ? "port" : "ports"}`];
  if (exposed) parts.push(`${exposed} exposed on LAN`);
  parts.push(`updated ${new Date(d.at).toLocaleTimeString()}`, `scan ${d.scanMs} ms`);
  head.append(el("p", "p-summary", parts.join(" · ")));
  head.append(el("p", "hint", "Every TCP port that listens on this Mac. View only: nothing here stops a process. Links open the port in a new tab."));
  if (d.groups.length) {
    const bar = el("div", "group-bar");
    bar.append(toggleAllButton("ports-toggle-all", d.groups.map((g) => g.key), portsOpenState, renderPorts));
    head.append(bar);
  }
  body.append(head);
  if (d.error) body.append(el("p", "u-warn", d.error));
  if (d.ok && d.total === 0) body.append(el("p", "empty", "Nothing listens on a TCP port right now."));
  for (const g of d.groups) body.append(portGroup(g));
  const root = portsEl.querySelector("#ports-body");
  const focus = focusedControl(root);
  root.replaceChildren(body);
  restoreFocus(root, focus);
}

// Installable app (PWA): the service worker only adds an offline page for when
// the viewer is down. It never serves /api/ data. Browsers without service
// workers (for example the menu bar app's web view) skip this.
if ("serviceWorker" in navigator && window.isSecureContext) {
  navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
}

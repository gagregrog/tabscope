// Picker UI. Runs either inside the page overlay iframe (?mode=overlay) or as
// the toolbar popup / fallback popup window.

const MODE = new URLSearchParams(location.search).get("mode") === "overlay" ? "overlay" : "popup";
const MAX_RENDERED = 300;
const SELF_PREFIX = chrome.runtime.getURL("");
// Firefox has no _favicon endpoint, so its build drops the permission and
// the picker uses the icon URL the tab reports.
const FAVICON_BASE = chrome.runtime.getManifest().permissions?.includes("favicon")
  ? chrome.runtime.getURL("/_favicon/")
  : null;

const $query = document.getElementById("query");
const $results = document.getElementById("results");
const $preview = document.getElementById("preview");
const $count = document.getElementById("count");
const $mode = document.getElementById("mode");
const $statusText = document.getElementById("statusText");
const $undoButton = document.getElementById("undoButton");
const $statusEnd = document.getElementById("statusEnd");
const $keys = document.getElementById("keys");
const $promptLegend = document.getElementById("promptLegend");
const $resultsLegend = document.getElementById("resultsLegend");
const $dupes = document.getElementById("dupes");
const $dupeToggle = document.getElementById("dupeToggle");
const $dupeAction = document.getElementById("dupeAction");
const $dupeList = document.getElementById("dupeList");

let mode = "tabs"; // "tabs" | "domains" (see domains.js)
let entries = []; // { tab, title, url, rank } for every open tab, by rank
// Filtered and ordered. Tabs: { entry, score, quality, titlePos, urlPos };
// domains: { domain, score, positions }.
let items = [];
let selected = 0;
let selectedTabId; // the selected tab's id; kept across reloads
let currentTabId = null;
let dupesOf = new Map(); // tabId → the tabs it duplicates, itself included
let dupePlans = []; // { set, keeper, closing: Set of tabIds }, what ^⇧x does to each set
let dupeCount = 0; // tabs that ^⇧x would close
let dupePages = 0; // pages those tabs duplicate
let dupesOpen = false; // whether the list of all duplicates shows
let dupeNote = ""; // what the latest duplicates close left open
let settings = DEFAULT_SETTINGS;
const windowNumbers = new Map();

document.body.classList.add(MODE);
// Dev builds (./build.sh --dev) get a green outline.
if (chrome.runtime.getManifest().name.endsWith(" (dev)")) document.body.classList.add("dev");

function closePalette() {
  if (MODE === "overlay") parent.postMessage({ tabscope: "close" }, "*");
  else window.close();
}

// Reloading the extension cuts a still-open overlay off from the chrome.*
// APIs (they throw "Extension context invalidated"), so it just closes.
function extensionAlive() {
  if (chrome.runtime?.id) return true;
  closePalette();
  return false;
}

function faviconUrl(tab, size) {
  if (!FAVICON_BASE) {
    // Firefox's own pages report chrome:// icons that extensions can't load.
    const icon = tab.favIconUrl;
    return icon && !icon.startsWith("chrome:") ? icon : "icons/icon32.png";
  }
  const url = new URL(FAVICON_BASE);
  url.searchParams.set("pageUrl", tab.url || "");
  url.searchParams.set("size", String(size));
  return url.href;
}

async function send(msg) {
  const reply = await chrome.runtime.sendMessage(msg);
  if (!reply?.ok) throw new Error(reply?.error ?? "No reply from the background script");
  return reply.result;
}

// `keep` keeps the selected domain, for a reload after a domain action.
async function load(keep = false) {
  // Tab groups load on the side: a browser that never answers them must not
  // hold up the finder.
  const groupsLoaded = refreshGroupState();
  const [{ tabs: all, activeId, mru }, loaded] = await Promise.all([send({ type: "list-tabs" }), loadSettings()]);
  settings = loaded;
  currentTabId = activeId;
  for (const tab of all) {
    if (!windowNumbers.has(tab.windowId)) windowNumbers.set(tab.windowId, windowNumbers.size + 1);
  }

  // Most recently used first (falling back to lastAccessed for tabs the MRU
  // list hasn't seen), with the tab you're on last, so ⏎ on an empty query
  // jumps back to the previous tab.
  const mruIndex = new Map((mru ?? []).map((id, i) => [id, i]));
  const isCurrent = (tab) => (tab.id === currentTabId ? 1 : 0);
  const mruPos = (tab) => mruIndex.get(tab.id) ?? mruIndex.size;

  entries = all
    .filter((tab) => !(tab.url || "").startsWith(SELF_PREFIX))
    .map(tabEntry)
    .sort(
      ({ tab: a }, { tab: b }) =>
        isCurrent(a) - isCurrent(b) || mruPos(a) - mruPos(b) || (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0),
    );
  entries.forEach((e, i) => (e.rank = i));
  buildDupes();
  if (mode === "domains") await groupsLoaded;
  buildDomains();
  update(keep);
}

function buildDupes() {
  const rankOf = new Map(entries.map((e) => [e.tab.id, e.rank]));
  const sets = duplicateSets(
    entries.map((e) => e.tab),
    settings,
  );
  dupesOf = new Map(sets.flatMap((set) => set.map((tab) => [tab.id, set])));
  dupePlans = sets.map((set) => {
    const keeper = pickKeeper(set, currentTabId, (tab) => rankOf.get(tab.id));
    const closing = dupesToClose(set, keeper, settings.closePinnedDupes);
    return { set, keeper, closing: new Set(closing.map((t) => t.id)) };
  });
  dupeCount = dupePlans.reduce((n, plan) => n + plan.closing.size, 0);
  dupePages = dupePlans.filter((plan) => plan.closing.size).length;
}

// The line under the results: the undo of the latest duplicates close
// while it runs, else the count of duplicates in all tabs. Its toggle
// shows the list of all duplicates.
function renderDupeSlot() {
  const undo = mode === "tabs" ? latestUndo() : null;
  $dupes.hidden = mode !== "tabs" || (!undo && !dupeCount);
  $dupes.classList.toggle("undo", Boolean(undo));
  const arrow = dupesOpen ? "▾" : "▸";
  $dupeToggle.setAttribute("aria-expanded", String(dupesOpen));
  if (undo) {
    $dupeToggle.textContent = `${arrow} ${[describeUndo(undo), dupeNote].filter(Boolean).join(" · ")}`;
    $dupeAction.textContent = `^z undo (${secondsLeft(undo)}s)`;
    $dupeAction.title = "Reopen the tabs (^z)";
  } else {
    $dupeToggle.textContent = `${arrow} ${plural(dupeCount, "duplicate")} of ${plural(dupePages, "page")}`;
    $dupeAction.textContent = "^⇧x close all";
    $dupeAction.title = "Close every duplicate tab (^⇧x)";
  }
}

// Every set of duplicates, marked with what ^⇧x does to each tab. A click
// on a tab switches to it.
function renderDupeList() {
  $dupeList.hidden = !dupesOpen;
  if (!dupesOpen) return;
  if (!dupePlans.length) {
    const li = document.createElement("li");
    li.className = "page";
    li.textContent = "No duplicates left.";
    $dupeList.replaceChildren(li);
    return;
  }
  const marker = (plan, tab) => {
    if (tab.id === plan.keeper.id) return "keep";
    return plan.closing.has(tab.id) ? "✕" : "pin";
  };
  $dupeList.replaceChildren(
    ...dupePlans.flatMap((plan) => {
      const page = document.createElement("li");
      page.className = "page";
      page.textContent = plan.keeper.title || shortUrl(tabUrl(plan.keeper));
      const tabs = plan.set.map((tab) => {
        const li = document.createElement("li");
        li.className = "tab";
        li.dataset.tabId = String(tab.id);
        const where = `${shortUrl(tabUrl(tab))} · window ${windowNumbers.get(tab.windowId)}`;
        li.append(span("marker", marker(plan, tab)), span("where", where));
        return li;
      });
      return [page, ...tabs];
    }),
  );
}

function toggleDupes() {
  dupesOpen = !dupesOpen;
  renderDupeSlot();
  renderDupeList();
}

function update(keep = false) {
  const terms = $query.value.trim().split(/\s+/).filter(Boolean);
  selected = 0;
  if (mode === "domains") {
    items = domainItems(terms);
    if (keep) selected = Math.max(0, items.findIndex((item) => item.domain.host === selectedHost));
  } else if (terms.length === 0) {
    items = entries.map((entry) => ({ entry, score: 0, quality: 1, titlePos: new Set(), urlPos: new Set() }));
  } else {
    items = entries.map((e) => scoreEntry(e, terms, settings)).filter(Boolean);
    if (settings.sortBy === "score") items.sort((a, b) => b.score - a.score || a.entry.rank - b.entry.rank);
  }
  if (keep && mode === "tabs") selected = Math.max(0, items.findIndex((item) => item.entry.tab.id === selectedTabId));
  render();
}

function highlighted(text, positions) {
  const frag = document.createDocumentFragment();
  let run = "";
  let runIsMatch = false;
  const flush = () => {
    if (!run) return;
    if (runIsMatch) {
      const span = document.createElement("span");
      span.className = "match";
      span.textContent = run;
      frag.append(span);
    } else {
      frag.append(run);
    }
    run = "";
  };
  for (let i = 0; i < text.length; i++) {
    const isMatch = positions.has(i);
    if (isMatch !== runIsMatch) flush();
    runIsMatch = isMatch;
    run += text[i];
  }
  flush();
  return frag;
}

function render() {
  const frag = document.createDocumentFragment();
  items.slice(0, MAX_RENDERED).forEach((item, i) => {
    const li = mode === "domains" ? domainRow(item) : tabRow(item);
    li.dataset.i = String(i);
    frag.append(li);
  });
  $results.replaceChildren(frag);
  if (mode === "domains") {
    $promptLegend.textContent = "Domains";
    $resultsLegend.textContent = domainsLegend();
    $count.textContent = `${items.length} / ${domains.length}`;
  } else {
    $promptLegend.textContent = "Find Tabs";
    $resultsLegend.textContent = "Results";
    $count.textContent = `${items.length} / ${entries.length}`;
  }
  renderHint();
  renderDupeSlot();
  renderDupeList();
  renderSelection();
}

function tabRow(item) {
  const li = document.createElement("li");

  const caret = document.createElement("span");
  caret.className = "caret";

  const icon = document.createElement("img");
  icon.className = "icon";
  icon.src = faviconUrl(item.entry.tab, 32);

  const title = document.createElement("span");
  title.className = "title";
  title.append(highlighted(item.entry.title, item.titlePos));

  const url = document.createElement("span");
  url.className = "url";
  url.append(highlighted(item.entry.url, item.urlPos));

  li.append(caret, icon, title, url);
  const dupes = dupesOf.get(item.entry.tab.id);
  if (dupes) li.append(span("tag dupe", `×${dupes.length}`));
  return li;
}

function renderSelection() {
  $results.querySelector(".selected")?.classList.remove("selected");
  const li = $results.children[selected];
  if (li) {
    li.classList.add("selected");
    li.scrollIntoView({ block: "nearest" });
  }
  if (mode === "domains") {
    selectedHost = items[selected]?.domain.host;
    renderDomainPreview(items[selected]);
  } else {
    selectedTabId = items[selected]?.entry.tab.id;
    renderPreview(items[selected]);
  }
}

function relativeTime(ms) {
  if (!ms) return "—";
  const s = Math.round((Date.now() - ms) / 1000);
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

function renderPreview(item) {
  if (!item) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = entries.length ? "No matching tabs" : "Loading…";
    $preview.replaceChildren(empty);
    return;
  }
  const { tab } = item.entry;

  const head = document.createElement("div");
  head.className = "head";
  const icon = document.createElement("img");
  icon.src = faviconUrl(tab, 64);
  const h2 = document.createElement("h2");
  h2.append(highlighted(item.entry.title, item.titlePos));
  head.append(icon, h2);

  const fullUrl = document.createElement("p");
  fullUrl.className = "fullurl";
  fullUrl.textContent = tab.url || tab.pendingUrl || "";

  const status = [];
  if (tab.id === currentTabId) status.push("current tab");
  else if (tab.active) status.push("active in its window");
  if (tab.pinned) status.push("pinned");
  if (tab.audible) status.push("playing audio");
  if (tab.mutedInfo?.muted) status.push("muted");
  if (tab.discarded || tab.frozen) status.push("sleeping");
  if (tab.status === "loading") status.push("loading");
  const group = groupTitles.get(tab.groupId);

  const rows = [
    ["Window", `${windowNumbers.get(tab.windowId)} of ${windowNumbers.size}${tab.incognito ? " (private)" : ""}`],
    ["Position", `tab ${tab.index + 1}`],
    ["Last viewed", tab.id === currentTabId ? "now" : relativeTime(tab.lastAccessed)],
  ];
  if (group !== undefined) rows.push(["Group", group || "untitled"]);
  if (status.length) rows.push(["Status", status.join(", ")]);

  const dl = document.createElement("dl");
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    dl.append(dt, dd);
  }

  $preview.replaceChildren(head, fullUrl, dl, ...dupeList(tab));
}

// The selected tab's duplicates, marked with what ^x does to each.
function dupeList(tab) {
  const others = dupesOf.get(tab.id)?.filter((t) => t.id !== tab.id);
  if (!others) return [];
  const closing = new Set(dupesToClose(others, tab, settings.closePinnedDupes).map((t) => t.id));
  const staying = others.length - closing.size;
  const label = document.createElement("div");
  label.className = "window";
  label.textContent = `${plural(others.length, "duplicate")} · ^x closes ${closing.size}${staying ? `, ${staying} pinned ${staying === 1 ? "stays" : "stay"}` : ""}`;
  const rows = others.map((t) => {
    const group = groupTitles.get(t.groupId);
    const where = [`window ${windowNumbers.get(t.windowId)}`, group !== undefined && `group "${group || "untitled"}"`];
    return { ...t, title: `${shortUrl(tabUrl(t))} · ${where.filter(Boolean).join(", ")}` };
  });
  return [label, tabList(rows, (t) => (closing.has(t.id) ? "✕" : t.pinned ? "pin" : ""))];
}

// The URL without its scheme, so tabs of one page differ at a glance.
function shortUrl(url) {
  return url.replace(/^https?:\/\//, "");
}

function move(delta) {
  const count = Math.min(items.length, MAX_RENDERED);
  if (!count) return;
  selected = (selected + delta + count) % count;
  renderSelection();
}

function moveClamped(delta) {
  const count = Math.min(items.length, MAX_RENDERED);
  if (!count) return;
  selected = Math.max(0, Math.min(count - 1, selected + delta));
  renderSelection();
}

async function activateSelected() {
  if (mode === "domains") return toggleSelectedGroup();
  const item = items[selected];
  if (!item) return;
  const { id, windowId } = item.entry.tab;
  await send({ type: "activate", tabId: id, windowId }).catch(() => {});
  closePalette();
}

function openSettings() {
  send({ type: "open-options" });
  closePalette();
}

async function closeSelectedTab() {
  const item = items[selected];
  if (!item) return;
  const { id } = item.entry.tab;
  if (!(await send({ type: "close-tab", tabId: id }))) return;
  entries = entries.filter((e) => e.tab.id !== id);
  buildDupes();
  items.splice(selected, 1);
  selected = Math.max(0, Math.min(selected, items.length - 1));
  render();
}

// Closes the duplicates of the selected tab, or with `all`, of every tab.
async function closeDupes(all) {
  const item = items[selected];
  if (!all && !item) return;
  if (!all && !dupesOf.has(item.entry.tab.id)) return say("This tab has no duplicates.");
  message = "";
  try {
    const { closed, pinnedKept } = await send({ type: "close-dupes", keepTabId: all ? undefined : item.entry.tab.id });
    dupeNote = closed && pinnedKept ? `left ${pinnedKept} pinned` : "";
    if (!closed) {
      message = pinnedKept
        ? `Left ${plural(pinnedKept, "pinned duplicate")}. Settings can let ^x close them.`
        : "No duplicates to close.";
    }
  } catch (err) {
    say(err.message);
  }
  await load(true);
}

document.addEventListener("keydown", (e) => {
  if (!extensionAlive()) return;
  const ctrl = e.ctrlKey && !e.metaKey && !e.altKey;
  let handled = true;
  if (e.key === "Escape" || (ctrl && e.key === "c")) closePalette();
  else if (e.key === "Enter") activateSelected();
  else if (e.key === "ArrowDown" || (ctrl && (e.key === "n" || e.key === "j"))) move(1);
  else if (e.key === "ArrowUp" || (ctrl && (e.key === "p" || e.key === "k"))) move(-1);
  else if (e.key === "PageDown") moveClamped(10);
  else if (e.key === "PageUp") moveClamped(-10);
  else if ((ctrl && e.key === "d") || (e.altKey && e.code === "KeyD")) {
    if (mode === "domains") closeSelectedDomain();
    else closeSelectedTab();
  } else if (ctrl && e.key === "g") toggleMode();
  else if (mode === "domains" && ctrl && e.key === "a") toggleAutoGroup();
  else if (mode === "domains" && ctrl && e.key === "z") undoLast();
  else if (mode === "tabs" && ctrl && (e.key === "x" || e.key === "X")) closeDupes(e.shiftKey);
  else if (mode === "tabs" && ctrl && e.key === "z") undoLatest();
  else if (mode === "tabs" && ctrl && e.key === "e") toggleDupes();
  else if (ctrl && e.key === "u") {
    $query.value = "";
    update();
  } else if (ctrl && e.key === ",") openSettings();
  else handled = false;
  if (handled) e.preventDefault();
});

$query.addEventListener("input", () => extensionAlive() && update());

$results.addEventListener("mousemove", (e) => {
  if (!extensionAlive()) return;
  const li = e.target.closest("li");
  if (li && Number(li.dataset.i) !== selected) {
    selected = Number(li.dataset.i);
    renderSelection();
  }
});
$results.addEventListener("click", (e) => {
  if (!extensionAlive()) return;
  const undoTag = e.target.closest("[data-undo]");
  if (undoTag) undoById(undoTag.dataset.undo);
  else if (e.target.closest("li")) activateSelected();
});

document.getElementById("backdrop").addEventListener("mousedown", closePalette);
document.getElementById("settings").addEventListener("click", () => extensionAlive() && openSettings());
$mode.addEventListener("click", () => extensionAlive() && toggleMode());
$dupeToggle.addEventListener("click", () => extensionAlive() && toggleDupes());
$dupeAction.addEventListener("click", () => {
  if (!extensionAlive()) return;
  const undo = latestUndo();
  if (undo) undoEntry(undo);
  else closeDupes(true);
});
$dupeList.addEventListener("click", async (e) => {
  const li = extensionAlive() && e.target.closest("[data-tab-id]");
  if (!li) return;
  const tab = entries.find((entry) => entry.tab.id === Number(li.dataset.tabId))?.tab;
  if (!tab) return;
  await send({ type: "activate", tabId: tab.id, windowId: tab.windowId }).catch(() => {});
  closePalette();
});
$undoButton.addEventListener("click", () => {
  const latest = extensionAlive() && latestPending();
  if (latest) undoEntry(latest);
});

// Keep typing focus in the prompt no matter where you click.
document.addEventListener("mousedown", (e) => {
  if (e.target !== $query) e.preventDefault();
});
window.addEventListener("focus", () => $query.focus());

$query.focus();
renderHint();
renderPreview(null);
load().catch((err) => {
  const msg = document.createElement("div");
  msg.className = "empty";
  msg.textContent = `Couldn't load tabs: ${err?.message ?? err}`;
  $preview.replaceChildren(msg);
});

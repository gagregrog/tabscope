// The picker's Domains mode: lists open tabs by hostname, and groups, auto
// groups or closes a domain's tabs. The background script does the tab work.
// Shares its state and helpers with palette.js.

const SYSTEM_LABEL = "system pages";
const UNSUPPORTED_TEXT = "Tab groups aren't supported in this browser.";

let domains = []; // { host (null for system pages), label, tabs, closed, size }
let groupState = { canGroup: false, grouping: DEFAULT_GROUPING, pending: [], groups: [] }; // pending: undo entries
let groupTitles = new Map(); // groupId → title
let selectedHost; // the selected domain's host; kept across reloads
let message = "";
let undoTicker = 0;

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const secondsLeft = (entry) => Math.max(0, Math.ceil((entry.expires - Date.now()) / 1000));

async function refreshGroupState() {
  try {
    groupState = await send({ type: "grouping-state" });
  } catch {
    // The finder works without it; Domains then offers no grouping.
  }
  groupTitles = new Map(groupState.groups.map((g) => [g.id, g.title]));
  startTicker();
  if (!entries.length) return;
  buildDomains();
  if (mode === "domains") update(true);
  else {
    renderSelection();
    renderDupeSlot();
  }
}

// Closed domains stay listed while their undo runs, at the size they had.
function buildDomains() {
  const byHost = new Map();
  for (const { tab } of entries) {
    const host = hostOf(tab.url || tab.pendingUrl || "");
    if (!byHost.has(host)) byHost.set(host, []);
    byHost.get(host).push(tab);
  }
  const closes = groupState.pending.filter((e) => e.kind === "close");
  for (const entry of closes) if (!byHost.has(entry.host)) byHost.set(entry.host, []);
  domains = [...byHost].map(([host, tabs]) => {
    const closed = closes.filter((e) => e.host === host).at(-1) ?? null;
    tabs.sort((a, b) => windowNumbers.get(a.windowId) - windowNumbers.get(b.windowId) || a.index - b.index);
    return { host, label: host ?? SYSTEM_LABEL, tabs, closed, size: tabs.length || closed?.tabs.length || 0 };
  });
  domains.sort(
    (a, b) => (a.host === null) - (b.host === null) || b.size - a.size || a.label.localeCompare(b.label),
  );
}

function domainItems(terms) {
  if (!terms.length) return domains.map((domain) => ({ domain, positions: new Set() }));
  const titlesOnly = { ...settings, matchUrls: false };
  const matches = domains
    .map((domain) => {
      const m = scoreEntry({ title: domain.label, url: "" }, terms, titlesOnly);
      return m && { domain, score: m.score, positions: m.titlePos };
    })
    .filter(Boolean);
  if (settings.sortBy === "score") matches.sort((a, b) => b.score - a.score);
  return matches;
}

function isAutoGrouped(domain) {
  return groupState.canGroup && domain.host !== null && autoGroups(groupState.grouping, domain.host);
}

function domainIcon(domain, size) {
  if (domain.tabs[0]) return faviconUrl(domain.tabs[0], size);
  if (domain.host) return faviconUrl({ url: `https://${domain.host}/` }, size);
  return "icons/icon32.png";
}

function span(className, content) {
  const el = document.createElement("span");
  el.className = className;
  el.append(content);
  return el;
}

const undoTagText = (entry) => `undo ${secondsLeft(entry)}s`;

function domainRow({ domain, positions }) {
  const li = document.createElement("li");
  const closedOnly = domain.closed && !domain.tabs.length;
  if (closedOnly) li.classList.add("closed");

  const icon = document.createElement("img");
  icon.className = "icon";
  icon.src = domainIcon(domain, 32);

  let tagEl;
  if (domain.closed) {
    tagEl = document.createElement("button");
    tagEl.type = "button";
    tagEl.className = "tag undo undo-button";
    tagEl.dataset.undo = domain.closed.id;
    tagEl.title = "Reopen the tabs (^z)";
    tagEl.textContent = undoTagText(domain.closed);
  } else {
    tagEl = span("tag", isAutoGrouped(domain) ? "auto" : "");
  }

  li.append(
    span("caret", ""),
    icon,
    span("host", highlighted(domain.label, positions)),
    tagEl,
    span("count", String(domain.size)),
  );
  return li;
}

function definitionList(rows) {
  const dl = document.createElement("dl");
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    dl.append(dt, dd);
  }
  return dl;
}

function tabList(tabs, marker) {
  const ul = document.createElement("ul");
  ul.className = "tabs";
  for (const tab of tabs) {
    const li = document.createElement("li");
    li.append(span("marker", marker(tab)), span("title", tab.title || tab.url));
    ul.append(li);
  }
  return ul;
}

function renderDomainPreview(item) {
  if (!item) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = entries.length ? "No matching domains" : "Loading…";
    $preview.replaceChildren(empty);
    return;
  }
  const { domain } = item;

  const head = document.createElement("div");
  head.className = "head";
  const icon = document.createElement("img");
  icon.src = domainIcon(domain, 64);
  const h2 = document.createElement("h2");
  h2.append(highlighted(domain.label, item.positions));
  head.append(icon, h2);

  const summary = document.createElement("p");
  summary.className = "fullurl";

  if (!domain.tabs.length && domain.closed) {
    h2.classList.add("closed");
    summary.classList.add("undo");
    summary.textContent = `Closed ${plural(domain.closed.tabs.length, "tab")}. ^z reopens them where they were.`;
    const rows = definitionList([["Undo", `${secondsLeft(domain.closed)}s left`]]);
    const label = document.createElement("div");
    label.className = "window";
    label.textContent = "Closed tabs";
    $preview.replaceChildren(head, summary, rows, label, tabList(domain.closed.tabs, () => ""));
    return;
  }

  const windows = [...new Set(domain.tabs.map((t) => t.windowId))];
  summary.textContent = `${plural(domain.tabs.length, "tab")} in ${plural(windows.length, "window")}`;

  const pinned = domain.tabs.filter((t) => t.pinned).length;
  const inGroup = (tab) => groupTitles.get(tab.groupId) === domain.host;
  const rows = [];
  if (domain.host === null) rows.push(["Auto group", "not for system pages"]);
  else if (!groupState.canGroup) rows.push(["Auto group", "not supported in this browser"]);
  else {
    const all = groupState.grouping.all;
    if (isAutoGrouped(domain)) rows.push(["Auto group", all ? "on (every domain)" : "on"]);
    else rows.push(["Auto group", all ? "off (excluded)" : "off"]);
    const grouped = domain.tabs.filter(inGroup).length;
    rows.push(["Grouped", `${grouped} of ${domain.tabs.length - pinned}${grouped ? `, in group "${domain.host}"` : ""}`]);
  }
  if (pinned) {
    const groupable = groupState.canGroup && domain.host !== null;
    rows.push(["Pinned", groupable ? `${pinned}, stays out of the group` : String(pinned)]);
  }
  if (domain.closed) {
    rows.push(["Closed", `${plural(domain.closed.tabs.length, "tab")}, ^z undo (${secondsLeft(domain.closed)}s)`]);
  }

  const marker = (tab) => {
    if (tab.pinned) return "pin";
    if (!groupState.canGroup || domain.host === null) return "";
    return inGroup(tab) ? "●" : "○";
  };
  const lists = windows.flatMap((windowId) => {
    const label = document.createElement("div");
    label.className = "window";
    label.textContent = `Window ${windowNumbers.get(windowId)}`;
    return [label, tabList(domain.tabs.filter((t) => t.windowId === windowId), marker)];
  });

  $preview.replaceChildren(head, summary, definitionList(rows), ...lists);
}

function domainsLegend() {
  const tabs = domains.reduce((n, d) => n + d.tabs.length, 0);
  const listed = `${plural(domains.length, "domain")} · ${plural(tabs, "tab")}`;
  if (!groupState.canGroup) return listed;
  return `${listed} · auto group: ${groupState.grouping.all ? "every domain" : "per domain"}`;
}

function latestPending() {
  return groupState.pending.at(-1) ?? null;
}

// The undo that ^z offers: in the finder, only a duplicates close.
function latestUndo() {
  if (mode === "domains") return latestPending();
  return groupState.pending.filter((e) => e.kind === "dupes").at(-1) ?? null;
}

function undoLatest() {
  const entry = latestUndo();
  if (!entry) return say("Nothing to undo.");
  return undoEntry(entry);
}

function describeUndo(entry) {
  if (entry.kind === "close") return `Closed ${plural(entry.tabs.length, "tab")} from ${entry.host ?? SYSTEM_LABEL}`;
  if (entry.kind === "dupes") return `Closed ${plural(entry.tabs.length, "duplicate tab")}`;
  if (entry.kind === "group") return `Grouped ${entry.host}`;
  if (entry.kind === "ungroup") return `Ungrouped ${entry.host}`;
  return entry.on ? `Auto grouping ${entry.host}` : `Stopped auto grouping ${entry.host}`;
}

// Sets text in place, so a click on the undo button survives the countdown.
function renderHint() {
  const latest = mode === "domains" ? latestPending() : null;
  const text = [message, latest && describeUndo(latest)].filter(Boolean).join(" · ");
  $statusText.textContent = text ? `${text} · ` : "";
  $undoButton.hidden = !latest;
  $undoButton.textContent = latest ? `^z undo (${secondsLeft(latest)}s)` : "";
  $statusEnd.textContent = latest ? " · " : "";
  let keys;
  if (mode === "tabs") {
    keys = "⏎ open · ^n/^p move · ^d close tab · ^x close dupes · ^u clear · ^g domains · ^, settings · esc quit";
  }
  else if (groupState.canGroup) keys = "⏎ group/ungroup · ^a auto group · ^d close all · ^z undo · ^g tabs · esc quit";
  else keys = "^d close all · ^z undo · ^g tabs · esc quit";
  // Each key and its label stay on one line; the hint wraps between them.
  $keys.replaceChildren(
    ...keys.split(" · ").flatMap((item, i) => [...(i ? [" · "] : []), span("key", item)]),
  );
}

// Counts the undo windows down, and drops a closed domain when its undo
// runs out. Between expiries it changes only the countdown text.
function startTicker() {
  clearInterval(undoTicker);
  if (!groupState.pending.length) return;
  undoTicker = setInterval(() => {
    if (!extensionAlive()) return;
    const live = groupState.pending.filter((e) => e.expires > Date.now());
    if (live.length !== groupState.pending.length) {
      groupState.pending = live;
      buildDomains();
      if (!live.length) clearInterval(undoTicker);
      if (mode === "domains") update(true);
      else renderDupeSlot();
      return;
    }
    if (mode !== "domains") return renderDupeSlot();
    for (const tag of $results.querySelectorAll("[data-undo]")) {
      const entry = live.find((e) => e.id === tag.dataset.undo);
      if (entry) tag.textContent = undoTagText(entry);
    }
    renderHint();
    renderSelection();
  }, 1000);
}

function say(text) {
  message = text;
  renderHint();
}

function selectedDomain() {
  return items[selected]?.domain ?? null;
}

async function reload() {
  await load(true);
}

async function toggleSelectedGroup() {
  const domain = selectedDomain();
  if (!domain || !domain.tabs.length) return;
  if (!groupState.canGroup) return say(groupState.reason ?? UNSUPPORTED_TEXT);
  if (domain.host === null) return say("System pages can't be grouped.");
  try {
    const { ungrouped, pinned, moved, lone } = await send({ type: "toggle-group", host: domain.host });
    if (ungrouped && isAutoGrouped(domain)) {
      message = `Auto group puts ${domain.host} tabs back as they load. ^a turns it off.`;
    } else if (ungrouped) message = "";
    else if (lone && !moved) message = "This browser can't make a group of one tab.";
    else if (!moved) message = pinned ? `${domain.host} has only pinned tabs.` : "";
    else message = pinned ? `Left ${pinned} pinned.` : "";
  } catch (err) {
    say(err.message);
  }
  await reload();
}

async function toggleAutoGroup() {
  const domain = selectedDomain();
  if (!domain) return;
  if (!groupState.canGroup) return say(groupState.reason ?? UNSUPPORTED_TEXT);
  if (domain.host === null) return say("System pages can't be grouped.");
  const on = !autoGroups(groupState.grouping, domain.host);
  groupState.grouping = withAutoGroup(groupState.grouping, domain.host, on);
  say(on ? `Auto grouping ${domain.host}.` : `Stopped auto grouping ${domain.host}.`);
  render();
  try {
    await send({ type: "set-grouping", grouping: groupState.grouping, host: domain.host });
    message = "";
  } catch (err) {
    say(err.message);
  }
  await reload();
}

async function closeSelectedDomain() {
  const domain = selectedDomain();
  if (!domain || !domain.tabs.length) return;
  message = "";
  try {
    await send({ type: "close-domain", host: domain.host });
  } catch (err) {
    say(err.message);
  }
  await reload();
}

function undoneText({ kind, host, on, restored, total }) {
  if (kind === "group" || kind === "ungroup") return `Put the tabs of ${host} back in their groups.`;
  if (kind === "auto") return `Auto group is ${on ? "off" : "on"} again for ${host}.`;
  return restored === total
    ? `Reopened ${plural(total, "tab")}.`
    : `Reopened ${restored} of ${plural(total, "tab")}. Extensions can't open the others.`;
}

// Undoes the selected domain's close, or else the latest action.
function undoLast() {
  const entry = selectedDomain()?.closed ?? latestPending();
  if (!entry) return say("Nothing to undo.");
  return undoEntry(entry);
}

function undoById(id) {
  const entry = groupState.pending.find((e) => e.id === id);
  if (!entry) return say("The undo window has expired.");
  return undoEntry(entry);
}

async function undoEntry(entry) {
  selectedHost = entry.host;
  try {
    say(undoneText(await send({ type: "undo", id: entry.id })));
  } catch (err) {
    say(err.message);
  }
  await reload();
}

function toggleMode() {
  mode = mode === "tabs" ? "domains" : "tabs";
  document.body.classList.toggle("domains", mode === "domains");
  $mode.setAttribute("aria-pressed", String(mode === "domains"));
  $mode.title = mode === "domains" ? "Tabs (^g)" : "Domains (^g)";
  $mode.setAttribute("aria-label", mode === "domains" ? "Tabs" : "Domains");
  $query.value = "";
  message = "";
  update();
  if (mode === "domains") refreshGroupState();
}

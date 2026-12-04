// Commands, plus a most-recently-used (MRU) list of tabs across all windows,
// which drives the picker's ordering, the quick swap and the back/forward walk.
//
// The walk works like a vim jumplist. Walking back steps through a snapshot of
// the MRU list without reordering it, so repeated presses keep going further
// back instead of bouncing between two tabs. The walk ends when a tab is
// activated any other way; the tab it stopped on then counts as visited.
//
// The service worker can be stopped at any time, so the state lives in
// storage.session (kept until the browser quits, like tab IDs).

// Firefox loads settings.js from the manifest; a Chrome service worker
// imports it here.
if (typeof importScripts === "function") importScripts("settings.js");

let state = null; // { mru: tabId[], walk: { list: tabId[], index } | null }

// Returns a function that runs tasks one at a time.
function makeQueue() {
  let queue = Promise.resolve();
  return (fn) => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };
}

// Run state changes one at a time; events and commands interleave otherwise.
const serial = makeQueue();

async function getState() {
  if (state) return state;
  const { nav } = await chrome.storage.session.get("nav");
  if (nav) return (state = nav);
  const tabs = await chrome.tabs.query({});
  tabs.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0));
  return (state = { mru: tabs.map((t) => t.id), walk: null });
}

function saveState() {
  return chrome.storage.session.set({ nav: state });
}

function promote(s, tabId) {
  s.mru = [tabId, ...s.mru.filter((id) => id !== tabId)];
}

function endWalk(s) {
  if (!s.walk) return;
  promote(s, s.walk.list[s.walk.index]);
  s.walk = null;
}

async function focusTab(tabId) {
  const tab = await chrome.tabs.update(tabId, { active: true });
  await chrome.windows.update(tab.windowId, { focused: true });
}

function visited(tabId) {
  return serial(async () => {
    const s = await getState();
    // Our own walk landing on a tab, or its window gaining focus.
    if (s.walk?.list[s.walk.index] === tabId) return;
    endWalk(s);
    promote(s, tabId);
    await saveState();
  });
}

chrome.tabs.onActivated.addListener(({ tabId }) => visited(tabId));

chrome.windows.onFocusChanged.addListener(async (windowId) => {
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  const [tab] = await chrome.tabs.query({ active: true, windowId });
  if (tab) visited(tab.id);
});

chrome.tabs.onRemoved.addListener((tabId) =>
  serial(async () => {
    const s = await getState();
    s.mru = s.mru.filter((id) => id !== tabId);
    if (s.walk) {
      const i = s.walk.list.indexOf(tabId);
      if (i === s.walk.index) s.walk = null;
      else if (i >= 0) {
        s.walk.list.splice(i, 1);
        if (i < s.walk.index) s.walk.index--;
      }
    }
    await saveState();
  }),
);

// Prerendering can swap a tab for a new one with a different ID.
chrome.tabs.onReplaced.addListener((added, removed) =>
  serial(async () => {
    const s = await getState();
    const swap = (id) => (id === removed ? added : id);
    s.mru = s.mru.map(swap);
    if (s.walk) s.walk.list = s.walk.list.map(swap);
    await saveState();
  }),
);

// Moves the walk `step` places (+1 = further back), skipping closed tabs.
function walk(step) {
  return serial(async () => {
    const s = await getState();
    if (!s.walk) {
      if (step < 0) return;
      s.walk = { list: [...s.mru], index: 0 };
    }
    const w = s.walk;
    const start = w.index;
    for (let i = start + step; i >= 0 && i < w.list.length; i += step) {
      try {
        // Saved before focusing, so visited() recognizes the activation as ours.
        w.index = i;
        await saveState();
        await focusTab(w.list[i]);
        return;
      } catch {
        // Tab is gone; try the next one.
      }
    }
    w.index = start;
    await saveState();
  });
}

function swapToPrevious() {
  return serial(async () => {
    const s = await getState();
    endWalk(s);
    await saveState();
    for (const tabId of s.mru.slice(1)) {
      try {
        await focusTab(tabId);
        return;
      } catch {
        // Tab is gone; try the next one.
      }
    }
  });
}

// Injects the picker overlay into the current page. Pages that can't be
// scripted (brave://, the Web Store, the new tab page, PDFs) fall back to the
// toolbar popup, or a small popup window if that isn't allowed either.
async function openPicker(tab) {
  tab ??= (await chrome.tabs.query({ active: true, currentWindow: true }))[0];
  try {
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      files: ["overlay.js"],
    });
  } catch {
    openFallback();
  }
}

async function openFallback() {
  try {
    await chrome.action.openPopup();
  } catch {
    chrome.windows.create({
      url: "palette.html",
      type: "popup",
      width: 800,
      height: 520,
    });
  }
}

chrome.commands.onCommand.addListener((command, tab) => {
  if (command === "open-tabscope") openPicker(tab);
  else if (command === "previous-tab") swapToPrevious();
  else if (command === "walk-back") walk(1);
  else if (command === "walk-forward") walk(-1);
});

async function listTabs() {
  const [tabs, [active], mru] = await Promise.all([
    chrome.tabs.query({}),
    chrome.tabs.query({ active: true, lastFocusedWindow: true }),
    serial(async () => (await getState()).mru),
  ]);
  return { tabs, activeId: active?.id ?? null, mru };
}

// Returns whether the tab is gone. Zen keeps pinned tabs (including tabs in
// folders) open when asked to close them.
async function closeTab(tabId) {
  await chrome.tabs.remove(tabId);
  try {
    await chrome.tabs.get(tabId);
    return false;
  } catch {
    return true;
  }
}

// Domains: groups a domain's unpinned tabs into a native tab group titled
// with its hostname, one group per window, and closes all of a domain's tabs.
// Auto grouping does the same grouping as tabs open, navigate or move
// between windows. The panel can undo each action for 10 seconds.

const UNSUPPORTED = "Tab groups aren't supported in this browser.";
const SLOW = "The browser didn't answer a tab group call in time.";
const STOPPED = "The browser stopped answering tab group calls. Restart the browser to try again.";
const GROUP_TIMEOUT_MS = 5000;
const TIMEOUTS_TO_DISABLE = 3;
const UNDO_MS = 10000;
const NO_GROUP = -1;
const SELF_PREFIX = chrome.runtime.getURL("");
const serialGroups = makeQueue();

async function canGroup() {
  if (!chrome.tabs.group || !chrome.tabs.ungroup || !chrome.tabGroups?.query || !chrome.tabGroups?.update) {
    return false;
  }
  return !(await groupingOffReason());
}

// Why grouping is off for this browser session, or null.
async function groupingOffReason() {
  const { groupingUnsupported } = await chrome.storage.session.get("groupingUnsupported");
  if (!groupingUnsupported) return null;
  return typeof groupingUnsupported === "string" ? groupingUnsupported : STOPPED;
}

function turnGroupingOff(reason) {
  return chrome.storage.session.set({ groupingUnsupported: reason });
}

// Arc has the tab-group API but never settles its calls. Three timeouts with
// no answered call between them turn grouping off until the browser
// restarts. A single slow call fails only itself.
let timeoutsInARow = 0;

function withTimeout(promise) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      if (++timeoutsInARow >= TIMEOUTS_TO_DISABLE) turnGroupingOff(STOPPED);
      reject(new Error(SLOW));
    }, GROUP_TIMEOUT_MS);
  });
  const answered = promise.then((value) => {
    timeoutsInARow = 0;
    return value;
  });
  return Promise.race([answered, timeout]).finally(() => clearTimeout(timer));
}

function tabHost(tab) {
  return hostOf(tab.pendingUrl || tab.url || "");
}

function inAGroup(tab) {
  return tab.groupId !== undefined && tab.groupId !== NO_GROUP;
}

// A group titled with a hostname belongs to the domain feature. Auto
// grouping never takes a tab out of any other group.
function isDomainGroup(group) {
  return /^([a-z0-9-]+\.)+[a-z0-9-]+$|^localhost$/.test(group?.title ?? "");
}

// Returns false when the browser dropped the group: Vivaldi keeps no group
// that holds a single tab. The check asks for the group itself, as Vivaldi's
// chrome.tabs.get still shows the old groupId right after the call.
async function groupInto(host, windowId, tabIds) {
  const groups = await chrome.tabGroups.query({ windowId });
  const existing = groups.find((g) => g.title === host);
  const groupId = await chrome.tabs.group(
    existing ? { tabIds, groupId: existing.id } : { tabIds, createProperties: { windowId } },
  );
  if (existing) return true;
  if (!(await chrome.tabGroups.query({ windowId })).some((g) => g.id === groupId)) return false;
  await chrome.tabGroups.update(groupId, { title: host });
  return true;
}

// A place records the group a tab is in, by id, title and color, so an undo
// can put the tab back, and can rebuild the group when it no longer exists.
function placeOf(tab, group) {
  return {
    tabId: tab.id,
    host: tabHost(tab),
    windowId: tab.windowId,
    groupId: group ? group.id : NO_GROUP,
    title: group?.title ?? "",
    color: group?.color,
  };
}

async function placesOf(tabs) {
  const groups = new Map((await withTimeout(chrome.tabGroups.query({}))).map((g) => [g.id, g]));
  return tabs.map((tab) => placeOf(tab, groups.get(tab.groupId)));
}

// Moves each tab that is still open back to its place. Returns how many of
// the tabs are still open.
async function restorePlaces(places) {
  const open = new Map((await chrome.tabs.query({})).map((t) => [t.id, t]));
  const groups = await withTimeout(chrome.tabGroups.query({}));
  const ungroup = [];
  const regroup = new Map(); // old groupId → { place, tabIds }
  let restored = 0;
  for (const place of places) {
    const tab = open.get(place.tabId);
    if (!tab) continue;
    restored++;
    if (place.groupId === NO_GROUP) {
      if (inAGroup(tab)) ungroup.push(tab.id);
    } else if (tab.groupId !== place.groupId) {
      if (!regroup.has(place.groupId)) regroup.set(place.groupId, { place, tabIds: [] });
      regroup.get(place.groupId).tabIds.push(tab.id);
    }
  }
  if (ungroup.length) await withTimeout(chrome.tabs.ungroup(ungroup));
  for (const { place, tabIds } of regroup.values()) {
    // The browser deletes a group when its last tab leaves it.
    const existing =
      groups.find((g) => g.id === place.groupId) ??
      groups.find((g) => place.title && g.windowId === place.windowId && g.title === place.title);
    if (existing) {
      await withTimeout(chrome.tabs.group({ tabIds, groupId: existing.id }));
      continue;
    }
    const windowId = open.get(tabIds[0]).windowId;
    const groupId = await withTimeout(chrome.tabs.group({ tabIds, createProperties: { windowId } }));
    const look = { title: place.title };
    if (place.color) look.color = place.color;
    await withTimeout(chrome.tabGroups.update(groupId, look));
  }
  return restored;
}

// Auto groups the tabs of `host` in one window, all in one call, so they
// can form a group of two or more in Vivaldi. Leaves pinned tabs and tabs in
// hand-made groups. Returns the places of the moved tabs, the count of tabs
// left in hand-made groups, and the count of tabs left alone because the
// browser dropped a group of one.
async function autoGroupHost(host, windowId) {
  const groups = new Map((await chrome.tabGroups.query({ windowId })).map((g) => [g.id, g]));
  const move = [];
  let kept = 0;
  for (const tab of await chrome.tabs.query({ windowId })) {
    if (tab.pinned || tabHost(tab) !== host) continue;
    const current = groups.get(tab.groupId);
    if (current?.title === host) continue;
    if (current && !isDomainGroup(current)) kept++;
    else move.push(tab);
  }
  if (!move.length) return { places: [], kept, lone: 0 };
  const places = move.map((tab) => placeOf(tab, groups.get(tab.groupId)));
  if (await groupInto(host, windowId, move.map((t) => t.id))) return { places, kept, lone: 0 };
  return { places: [], kept, lone: move.length };
}

function scheduleTab(tabId) {
  return serialGroups(async () => {
    if (!(await canGroup())) return;
    let tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      return; // Already closed.
    }
    const host = tabHost(tab);
    if (!host || tab.pinned || !autoGroups(await loadGrouping(), host)) return;
    await withTimeout(autoGroupHost(host, tab.windowId));
  }).catch((err) => console.warn("Auto group:", err.message));
}

// Auto groups every open tab. Runs inside serialGroups. Returns the places
// of the tabs it moved, the counts of tabs left in hand-made groups and of
// lone tabs the browser would not group, and the count and last error of
// the tabs it could not move.
async function groupOpenTabs(grouping) {
  const targets = new Map(); // "windowId host" → { windowId, host, count }
  for (const tab of await chrome.tabs.query({})) {
    const host = tabHost(tab);
    if (!host || tab.pinned || !autoGroups(grouping, host)) continue;
    const key = `${tab.windowId} ${host}`;
    if (!targets.has(key)) targets.set(key, { windowId: tab.windowId, host, count: 0 });
    targets.get(key).count++;
  }
  const result = { places: [], kept: 0, lone: 0, failed: 0, error: null };
  for (const { windowId, host, count } of targets.values()) {
    try {
      const { places, kept, lone } = await withTimeout(autoGroupHost(host, windowId));
      result.places.push(...places);
      result.kept += kept;
      result.lone += lone;
    } catch (err) {
      console.warn("Auto group:", err.message);
      result.failed += count;
      result.error = err.message;
      if (!(await canGroup())) break;
    }
  }
  return result;
}

function reconcile() {
  return serialGroups(async () => {
    if (await canGroup()) await groupOpenTabs(await loadGrouping());
  });
}

// Takes the tabs of each domain that `before` auto grouped and `after` does
// not out of the group titled with that domain. Returns their places.
async function ungroupTurnedOff(before, after) {
  const candidates = (await chrome.tabs.query({})).filter((t) => {
    const host = tabHost(t);
    return host && inAGroup(t) && autoGroups(before, host) && !autoGroups(after, host);
  });
  if (!candidates.length) return [];
  const places = (await placesOf(candidates)).filter((p) => p.title === p.host);
  if (places.length) await withTimeout(chrome.tabs.ungroup(places.map((p) => p.tabId)));
  return places;
}

chrome.tabs.onCreated.addListener((tab) => scheduleTab(tab.id));
chrome.tabs.onUpdated.addListener((tabId, change) => {
  // Not on groupId changes, which grouping itself causes.
  if (change.url !== undefined || change.status === "complete" || change.pinned === false) scheduleTab(tabId);
});
chrome.tabs.onAttached.addListener((tabId) => scheduleTab(tabId));
chrome.runtime.onStartup.addListener(() => reconcile());
chrome.runtime.onInstalled.addListener(() => reconcile());

// Panel actions wait here for an undo, so an undo still works after the
// picker closes. Each entry has { id, kind, host, expires }, and also:
// - "close": tabs: [{ url, title, index, windowId, pinned, group }], where
//   group is the tab's place or null.
// - "dupes": tabs, as for "close"; no host.
// - "group", "ungroup": places, of the tabs that moved.
// - "auto": on, the new state; places, of the tabs that moved.
const serialUndo = makeQueue();
let undoCount = 0;

async function undoEntries() {
  const { undo = [] } = await chrome.storage.session.get("undo");
  return undo.filter((entry) => entry.expires > Date.now());
}

function pushUndo(fields) {
  return serialUndo(async () => {
    const entry = { id: `${Date.now()}.${undoCount++}`, ...fields, expires: Date.now() + UNDO_MS };
    await chrome.storage.session.set({ undo: [...(await undoEntries()), entry] });
    return entry;
  });
}

function takeUndo(id) {
  return serialUndo(async () => {
    const entries = await undoEntries();
    const entry = entries.find((e) => e.id === id);
    if (!entry) throw new Error("The undo window has expired.");
    await chrome.storage.session.set({ undo: entries.filter((e) => e !== entry) });
    return entry;
  });
}

function domainTabs(tabs, host) {
  return tabs.filter((t) => !(t.url || "").startsWith(SELF_PREFIX) && tabHost(t) === host);
}

// Groups the domain's unpinned tabs or, when all of them are in the
// domain's groups already, ungroups them.
async function toggleDomainGroup(host) {
  const { ungrouped, grouped, pinned, lone, places } = await serialGroups(async () => {
    if (!host) throw new Error("System pages can't be grouped.");
    if (!(await canGroup())) throw new Error((await groupingOffReason()) ?? UNSUPPORTED);
    const tabs = domainTabs(await chrome.tabs.query({}), host);
    const unpinned = tabs.filter((t) => !t.pinned);
    const before = await placesOf(unpinned);
    if (before.length && before.every((p) => p.title === host)) {
      await withTimeout(chrome.tabs.ungroup(unpinned.map((t) => t.id)));
      return { ungrouped: unpinned.length, grouped: 0, pinned: tabs.length - unpinned.length, lone: 0, places: before };
    }
    const byWindow = new Map();
    for (const t of unpinned) byWindow.set(t.windowId, [...(byWindow.get(t.windowId) ?? []), t.id]);
    const dropped = new Set();
    for (const [windowId, tabIds] of byWindow) {
      if (!(await withTimeout(groupInto(host, windowId, tabIds)))) tabIds.forEach((id) => dropped.add(id));
    }
    return {
      ungrouped: 0,
      grouped: unpinned.length - dropped.size,
      pinned: tabs.length - unpinned.length,
      lone: dropped.size,
      places: before.filter((p) => !dropped.has(p.tabId)),
    };
  });
  if (ungrouped) {
    await pushUndo({ kind: "ungroup", host, places });
    return { ungrouped, grouped, pinned, lone, moved: 0 };
  }
  const moved = places.filter((p) => p.title !== host);
  if (moved.length) await pushUndo({ kind: "group", host, places: moved });
  return { ungrouped, grouped, pinned, lone, moved: moved.length };
}

// Saves the auto group choices, then groups the open tabs of domains turned
// on and ungroups those of domains turned off. `host` names the domain that
// a panel toggle changed; that change gets an undo. Returns what happened
// to the tabs, for the settings page.
async function setGrouping(grouping, host) {
  const result = await serialGroups(async () => {
    const before = await loadGrouping();
    await saveGrouping(grouping);
    if (!(await canGroup())) {
      const reason = (await groupingOffReason()) ?? UNSUPPORTED;
      return { canGroup: false, reason, places: [], grouped: 0, ungrouped: 0, kept: 0, lone: 0, failed: 0, error: null };
    }
    const off = await ungroupTurnedOff(before, grouping);
    const on = await groupOpenTabs(grouping);
    return {
      canGroup: await canGroup(),
      reason: await groupingOffReason(),
      places: [...off, ...on.places],
      grouped: on.places.length,
      ungrouped: off.length,
      kept: on.kept,
      lone: on.lone,
      failed: on.failed,
      error: on.error,
    };
  });
  const { places, ...summary } = result;
  if (host) {
    await pushUndo({ kind: "auto", host, on: autoGroups(grouping, host), places: places.filter((p) => p.host === host) });
  }
  return summary;
}

async function closeDomain(host) {
  const tabs = domainTabs(await chrome.tabs.query({}), host);
  if (!tabs.length) throw new Error("No tabs to close.");
  return closeTabs(tabs, { kind: "close", host });
}

// Closes the tabs and saves them, with `fields`, as an undo entry.
async function closeTabs(tabs, fields) {
  tabs = [...tabs].sort((a, b) => a.windowId - b.windowId || a.index - b.index);
  const places = (await canGroup()) ? await placesOf(tabs).catch(() => []) : [];
  const groupOf = new Map(places.filter((p) => p.groupId !== NO_GROUP).map((p) => [p.tabId, p]));
  const entry = await pushUndo({
    ...fields,
    tabs: tabs.map(({ id, url, title, index, windowId, pinned }) => ({
      url,
      title,
      index,
      windowId,
      pinned,
      group: groupOf.get(id) ?? null,
    })),
  });
  await chrome.tabs.remove(tabs.map((t) => t.id));
  return entry;
}

// Closes the duplicates of the tab `keepTabId`, or, without it, of every
// tab. Pinned duplicates stay unless the closePinnedDupes setting is on.
// Returns how many tabs closed and how many pinned duplicates stayed.
async function closeDuplicates(keepTabId) {
  const [settings, { tabs, activeId, mru }] = await Promise.all([loadSettings(), listTabs()]);
  const sets = duplicateSets(
    tabs.filter((t) => !(t.url || "").startsWith(SELF_PREFIX)),
    settings,
  );
  const rank = new Map(mru.map((id, i) => [id, i]));
  const rankOf = (tab) => rank.get(tab.id) ?? rank.size;
  let plans; // [set, keeper]
  if (keepTabId === undefined) {
    plans = sets.map((set) => [set, pickKeeper(set, activeId, rankOf)]);
  } else {
    const set = sets.find((s) => s.some((t) => t.id === keepTabId));
    plans = set ? [[set, set.find((t) => t.id === keepTabId)]] : [];
  }
  const close = plans.flatMap(([set, keeper]) => dupesToClose(set, keeper, settings.closePinnedDupes));
  const pinnedKept = plans.reduce((n, [set]) => n + set.length - 1, 0) - close.length;
  if (close.length) await closeTabs(close, { kind: "dupes" });
  return { closed: close.length, pinnedKept };
}

// Reopens the tabs in their windows, in index order, so each lands at its
// old position, then puts them back in their groups. A tab whose window is
// gone opens in the current window.
async function reopen(entry) {
  let restored = 0;
  const places = [];
  for (const { url, index, windowId, pinned, group } of entry.tabs) {
    const created = await chrome.tabs
      .create({ url, index, windowId, pinned, active: false })
      .catch(() => chrome.tabs.create({ url, pinned, active: false }))
      .catch(() => null); // Some system pages can't be opened by an extension.
    if (!created) continue;
    restored++;
    if (group) places.push({ ...group, tabId: created.id, windowId: created.windowId });
  }
  if (places.length) {
    await serialGroups(async () => {
      if (await canGroup()) await restorePlaces(places);
    }).catch((err) => console.warn("Undo:", err.message));
  }
  return { restored, total: entry.tabs.length };
}

async function undo(id) {
  const entry = await takeUndo(id);
  const result = { kind: entry.kind, host: entry.host, on: entry.on };
  if (entry.tabs) return { ...result, ...(await reopen(entry)) };
  await serialGroups(async () => {
    if (entry.kind === "auto") {
      await saveGrouping(withAutoGroup(await loadGrouping(), entry.host, !entry.on));
    }
    if (entry.places.length && (await canGroup())) await restorePlaces(entry.places);
  });
  return result;
}

async function groupingState() {
  let supported = await canGroup();
  const [grouping, pending, groups] = await Promise.all([
    loadGrouping(),
    undoEntries(),
    supported
      ? withTimeout(chrome.tabGroups.query({})).catch(() => {
          supported = false;
          return [];
        })
      : [],
  ]);
  return {
    canGroup: supported,
    reason: supported ? null : ((await groupingOffReason()) ?? UNSUPPORTED),
    grouping,
    pending,
    groups: groups.map(({ id, title, windowId }) => ({ id, title, windowId })),
  };
}

// The palette does all tab work through these messages. Firefox gives an
// extension frame inside a web page only content-script APIs, so the overlay
// has no chrome.tabs. A switch sent here also finishes if the palette's frame
// is torn down mid-way (e.g. the action popup closing).
const handlers = {
  "list-tabs": () => listTabs(),
  activate: (msg) => focusTab(msg.tabId).then(() => true),
  "close-tab": (msg) => closeTab(msg.tabId),
  "open-options": () => chrome.runtime.openOptionsPage(),
  "grouping-state": () => groupingState(),
  "toggle-group": (msg) => toggleDomainGroup(msg.host),
  "close-domain": (msg) => closeDomain(msg.host),
  "close-dupes": (msg) => closeDuplicates(msg.keepTabId),
  undo: (msg) => undo(msg.id),
  "set-grouping": (msg) => setGrouping(msg.grouping, msg.host),
};

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  const handler = handlers[msg?.type];
  if (!handler) return;
  handler(msg).then(
    (result) => sendResponse({ ok: true, result }),
    (err) => sendResponse({ ok: false, error: String(err?.message ?? err) }),
  );
  return true;
});

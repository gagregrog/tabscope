// Runs settings.js and background.js against a fake browser API.
// Usage: node --test

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const root = path.join(__dirname, "..");
const source = (name) => fs.readFileSync(path.join(root, name), "utf8");

function event() {
  const listeners = [];
  return { addListener: (fn) => listeners.push(fn), emit: (...args) => listeners.map((fn) => fn(...args)) };
}

function area() {
  const data = {};
  return {
    data,
    async get(keys) {
      if (keys === null || keys === undefined) return { ...data };
      if (typeof keys === "string") keys = [keys];
      if (Array.isArray(keys)) return Object.fromEntries(keys.filter((k) => k in data).map((k) => [k, data[k]]));
      return Object.fromEntries(Object.entries(keys).map(([k, d]) => [k, k in data ? data[k] : d]));
    },
    async set(items) {
      Object.assign(data, structuredClone(items));
    },
  };
}

// A browser with tabs in windows. `hang` makes tab-group calls never settle.
// `vivaldi` drops any group with fewer than two tabs, as Vivaldi 8.3 does.
function browser({ groups: withGroups = true, hang = false, vivaldi = false } = {}) {
  const tabs = new Map();
  const groups = new Map();
  let nextTab = 1;
  let nextGroup = 100;
  const never = new Promise(() => {});
  const inWindow = (windowId) => [...tabs.values()].filter((t) => t.windowId === windowId);
  const reindex = (windowId) =>
    inWindow(windowId)
      .sort((a, b) => a.index - b.index)
      .forEach((t, i) => (t.index = i));

  const chrome = {
    runtime: {
      getURL: (p) => `chrome-extension://self/${p.replace(/^\//, "")}`,
      getManifest: () => ({ name: "Tabscope", permissions: [] }),
      onMessage: event(),
      onStartup: event(),
      onInstalled: event(),
      openOptionsPage: async () => {},
    },
    tabs: {
      onActivated: event(),
      onRemoved: event(),
      onReplaced: event(),
      onCreated: event(),
      onUpdated: event(),
      onAttached: event(),
      async query({ windowId, active } = {}) {
        return [...tabs.values()]
          .filter((t) => windowId === undefined || t.windowId === windowId)
          .filter((t) => active === undefined || Boolean(t.active) === active)
          .map((t) => ({ ...t }));
      },
      async get(id) {
        if (!tabs.has(id)) throw new Error("No tab");
        return { ...tabs.get(id) };
      },
      async create({ url, index, windowId = 1, pinned = false }) {
        if (url.startsWith("about:")) throw new Error("Illegal URL");
        const count = inWindow(windowId).length;
        const at = index === undefined ? count : Math.min(index, count);
        inWindow(windowId).forEach((t) => t.index >= at && t.index++);
        const tab = { id: nextTab++, url, title: url, windowId, index: at, pinned, groupId: -1 };
        tabs.set(tab.id, tab);
        return { ...tab };
      },
      async remove(ids) {
        for (const id of [].concat(ids)) {
          const tab = tabs.get(id);
          tabs.delete(id);
          reindex(tab.windowId);
        }
        dropEmpty();
      },
      async update() {},
    },
    windows: { WINDOW_ID_NONE: -1, onFocusChanged: event(), update: async () => {} },
    commands: { onCommand: event() },
    storage: { session: area(), local: area(), sync: area() },
    scripting: {},
    action: {},
  };
  // Like the browser, deletes a group when its last tab leaves it.
  const dropEmpty = () => {
    for (const id of groups.keys()) {
      const members = [...tabs.values()].filter((t) => t.groupId === id);
      if (members.length >= (vivaldi ? 2 : 1)) continue;
      members.forEach((t) => (t.groupId = -1));
      groups.delete(id);
    }
  };
  if (withGroups) {
    chrome.tabs.group = async ({ tabIds, groupId, createProperties }) => {
      if (hang) return never;
      const id = groupId ?? nextGroup++;
      if (!groups.has(id)) groups.set(id, { id, title: "", windowId: createProperties.windowId });
      for (const tabId of tabIds) tabs.get(tabId).groupId = id;
      dropEmpty();
      return id;
    };
    chrome.tabs.ungroup = async (tabIds) => {
      if (hang) return never;
      for (const tabId of [].concat(tabIds)) tabs.get(tabId).groupId = -1;
      dropEmpty();
    };
    chrome.tabGroups = {
      query: async ({ windowId } = {}) =>
        hang ? never : [...groups.values()].filter((g) => windowId === undefined || g.windowId === windowId),
      update: async (id, change) => Object.assign(groups.get(id), change),
    };
  }

  // Short timers keep the 5-second tab-group timeout fast.
  const context = vm.createContext({
    chrome,
    console: { warn() {}, log: console.log },
    setTimeout: (fn, ms) => setTimeout(fn, ms / 100),
    clearTimeout,
    structuredClone,
    URL,
  });
  vm.runInContext(source("settings.js"), context);
  vm.runInContext(source("background.js"), context);

  function addTab(url, { windowId = 1, pinned = false, groupId = -1, notify = false, active = false } = {}) {
    const tab = { id: nextTab++, url, title: `Title of ${url}`, windowId, index: inWindow(windowId).length, pinned, groupId, active };
    tabs.set(tab.id, tab);
    if (notify) chrome.tabs.onCreated.emit({ ...tab });
    return tab;
  }

  function addGroup(title, windowId = 1, color = "grey") {
    const group = { id: nextGroup++, title, windowId, color };
    groups.set(group.id, group);
    return group;
  }

  function send(msg) {
    return new Promise((resolve, reject) => {
      chrome.runtime.onMessage.emit(msg, {}, (reply) => (reply.ok ? resolve(reply.result) : reject(new Error(reply.error))));
    });
  }

  // Lets queued background work finish.
  const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

  const titleOf = (tabId) => groups.get(tabs.get(tabId).groupId)?.title ?? null;
  const latestUndo = async () => (await send({ type: "grouping-state" })).pending.at(-1);

  return { chrome, tabs, groups, addTab, addGroup, send, settle, titleOf, latestUndo };
}

test("toggle-group groups unpinned tabs into one group per window", async () => {
  const b = browser();
  const a = b.addTab("https://example.com/a");
  const pinned = b.addTab("https://example.com/p", { pinned: true });
  const other = b.addTab("https://other.org/");
  const w2 = b.addTab("https://example.com/b", { windowId: 2 });

  const result = await b.send({ type: "toggle-group", host: "example.com" });

  assert.deepEqual({ ...result }, { ungrouped: 0, grouped: 2, pinned: 1, lone: 0, moved: 2 });
  const g1 = b.groups.get(b.tabs.get(a.id).groupId);
  const g2 = b.groups.get(b.tabs.get(w2.id).groupId);
  assert.equal(g1.title, "example.com");
  assert.equal(g2.title, "example.com");
  assert.notEqual(g1.id, g2.id);
  assert.equal(b.tabs.get(pinned.id).groupId, -1);
  assert.equal(b.tabs.get(other.id).groupId, -1);
});

test("toggle-group reuses a group with the domain's title", async () => {
  const b = browser();
  const existing = b.addGroup("example.com");
  const a = b.addTab("https://example.com/a");
  await b.send({ type: "toggle-group", host: "example.com" });
  assert.equal(b.tabs.get(a.id).groupId, existing.id);
  assert.equal(b.groups.size, 1);
});

test("toggle-group ungroups a domain whose tabs are all grouped, and undo regroups them", async () => {
  const b = browser();
  const a = b.addTab("https://example.com/a");
  const w2 = b.addTab("https://example.com/b", { windowId: 2 });
  const pinned = b.addTab("https://example.com/p", { pinned: true });
  await b.send({ type: "toggle-group", host: "example.com" });

  const result = await b.send({ type: "toggle-group", host: "example.com" });
  assert.equal(result.ungrouped, 2);
  assert.equal(b.titleOf(a.id), null);
  assert.equal(b.titleOf(w2.id), null);
  assert.equal(b.titleOf(pinned.id), null);
  assert.equal(b.groups.size, 0);

  const entry = await b.latestUndo();
  assert.equal(entry.kind, "ungroup");
  await b.send({ type: "undo", id: entry.id });
  assert.equal(b.titleOf(a.id), "example.com");
  assert.equal(b.titleOf(w2.id), "example.com");
});

test("toggle-group groups the rest when only some tabs are grouped", async () => {
  const b = browser();
  const group = b.addGroup("example.com");
  const a = b.addTab("https://example.com/a", { groupId: group.id });
  const loose = b.addTab("https://example.com/b");
  const result = await b.send({ type: "toggle-group", host: "example.com" });
  assert.equal(result.ungrouped, 0);
  assert.equal(result.moved, 1);
  assert.equal(b.titleOf(a.id), "example.com");
  assert.equal(b.titleOf(loose.id), "example.com");
});

test("toggle-group refuses system pages", async () => {
  const b = browser();
  b.addTab("about:blank");
  await assert.rejects(b.send({ type: "toggle-group", host: null }), /System pages/);
});

test("auto grouping groups new tabs of an included domain only", async () => {
  const b = browser();
  await b.send({ type: "set-grouping", grouping: { all: false, include: ["example.com"], exclude: [] } });
  const a = b.addTab("https://example.com/a", { notify: true });
  const c = b.addTab("https://example.com/c", { notify: true });
  const other = b.addTab("https://other.org/", { notify: true });
  const pinned = b.addTab("https://example.com/p", { pinned: true, notify: true });
  await b.settle();

  assert.notEqual(b.tabs.get(a.id).groupId, -1);
  assert.equal(b.tabs.get(a.id).groupId, b.tabs.get(c.id).groupId);
  assert.equal(b.groups.size, 1);
  assert.equal(b.tabs.get(other.id).groupId, -1);
  assert.equal(b.tabs.get(pinned.id).groupId, -1);
});

test("auto group all skips excluded domains", async () => {
  const b = browser();
  await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: ["mail.example.com"] } });
  const a = b.addTab("https://example.com/", { notify: true });
  const mail = b.addTab("https://mail.example.com/", { notify: true });
  await b.settle();
  assert.equal(b.groups.get(b.tabs.get(a.id).groupId).title, "example.com");
  assert.equal(b.tabs.get(mail.id).groupId, -1);
});

test("set-grouping groups the tabs already open and reports what moved", async () => {
  const b = browser();
  const research = b.addGroup("Research");
  const a = b.addTab("https://example.com/");
  b.addTab("https://example.com/r", { groupId: research.id });
  const result = await b.send({ type: "set-grouping", grouping: { all: false, include: ["example.com"], exclude: [] } });
  assert.equal(b.groups.get(b.tabs.get(a.id).groupId).title, "example.com");
  assert.deepEqual({ ...result }, { canGroup: true, reason: null, grouped: 1, ungrouped: 0, kept: 1, lone: 0, failed: 0, error: null });
});

test("set-grouping reports when grouping is off for the session", async () => {
  const b = browser();
  b.addTab("https://example.com/");
  await b.chrome.storage.session.set({ groupingUnsupported: true });
  const result = await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: [] } });
  assert.equal(result.canGroup, false);
  assert.equal(b.chrome.storage.local.data.grouping.all, true);
});

test("auto grouping leaves tabs in hand-made groups but moves them out of domain groups", async () => {
  const b = browser();
  const research = b.addGroup("Research");
  const old = b.addGroup("other.org");
  const kept = b.addTab("https://example.com/kept", { groupId: research.id });
  const moved = b.addTab("https://example.com/moved", { groupId: old.id });
  await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: [] } });

  assert.equal(b.tabs.get(kept.id).groupId, research.id);
  assert.equal(b.groups.get(b.tabs.get(moved.id).groupId).title, "example.com");
});

test("close-domain closes every tab of the domain and undo reopens them in place", async () => {
  const b = browser();
  b.addTab("https://other.org/");
  b.addTab("https://example.com/a");
  b.addTab("https://other.org/2");
  b.addTab("https://example.com/b", { pinned: true });
  b.addTab("https://example.com/c", { windowId: 2 });

  const entry = await b.send({ type: "close-domain", host: "example.com" });
  assert.equal(entry.tabs.length, 3);
  assert.deepEqual(
    [...b.tabs.values()].map((t) => t.url),
    ["https://other.org/", "https://other.org/2"],
  );

  const state = await b.send({ type: "grouping-state" });
  assert.deepEqual(state.pending.map((e) => e.id), [entry.id]);

  const result = await b.send({ type: "undo", id: entry.id });
  assert.equal(result.restored, 3);
  assert.equal(result.total, 3);
  const win1 = [...b.tabs.values()].filter((t) => t.windowId === 1).sort((x, y) => x.index - y.index);
  assert.deepEqual(
    win1.map((t) => t.url),
    ["https://other.org/", "https://example.com/a", "https://other.org/2", "https://example.com/b"],
  );
  assert.equal(win1[3].pinned, true);
  assert.equal([...b.tabs.values()].find((t) => t.windowId === 2).url, "https://example.com/c");

  await assert.rejects(b.send({ type: "undo", id: entry.id }), /expired/);
});

test("undo skips tabs an extension can't open", async () => {
  const b = browser();
  b.addTab("about:config");
  b.addTab("chrome://settings/");
  const entry = await b.send({ type: "close-domain", host: null });
  const result = await b.send({ type: "undo", id: entry.id });
  assert.equal(result.restored, 1);
  assert.equal(result.total, 2);
});

test("close-domain never closes the extension's own pages", async () => {
  const b = browser();
  b.addTab("chrome-extension://self/palette.html");
  await assert.rejects(b.send({ type: "close-domain", host: null }), /No tabs/);
  assert.equal(b.tabs.size, 1);
});

test("grouping-state reports no grouping without the tab-group API", async () => {
  const b = browser({ groups: false });
  const state = await b.send({ type: "grouping-state" });
  assert.equal(state.canGroup, false);
  await assert.rejects(b.send({ type: "toggle-group", host: "example.com" }), /aren't supported/);
});

test("one slow tab-group call fails alone; three in a row turn grouping off", async () => {
  const b = browser({ hang: true });
  b.addTab("https://example.com/");
  await assert.rejects(b.send({ type: "toggle-group", host: "example.com" }), /in time/);
  assert.equal(b.chrome.storage.session.data.groupingUnsupported, undefined);
  // The query in grouping-state times out too: the second timeout.
  assert.equal((await b.send({ type: "grouping-state" })).canGroup, false);
  assert.equal(b.chrome.storage.session.data.groupingUnsupported, undefined);
  await assert.rejects(b.send({ type: "toggle-group", host: "example.com" }), /in time/);
  await b.settle();
  assert.match(b.chrome.storage.session.data.groupingUnsupported, /stopped answering/);
  await assert.rejects(b.send({ type: "toggle-group", host: "example.com" }), /stopped answering/);
});

test("in Vivaldi, auto grouping groups a domain's tabs together and leaves a lone tab", async () => {
  const b = browser({ vivaldi: true });
  const a = b.addTab("https://example.com/a");
  const c = b.addTab("https://example.com/c");
  const lone = b.addTab("https://other.org/");
  const result = await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: [] } });
  assert.equal(b.titleOf(a.id), "example.com");
  assert.equal(b.titleOf(c.id), "example.com");
  assert.equal(b.titleOf(lone.id), null);
  assert.equal(result.grouped, 2);
  assert.equal(result.lone, 1);
  assert.equal(result.canGroup, true);

  const second = b.addTab("https://other.org/2", { notify: true });
  await b.settle();
  assert.equal(b.titleOf(lone.id), "other.org");
  assert.equal(b.titleOf(second.id), "other.org");
});

test("in Vivaldi, toggle-group reports a lone tab it couldn't group", async () => {
  const b = browser({ vivaldi: true });
  b.addTab("https://example.com/a");
  const result = await b.send({ type: "toggle-group", host: "example.com" });
  assert.equal(result.grouped, 0);
  assert.equal(result.lone, 1);
  assert.equal(result.moved, 0);
  assert.equal((await b.send({ type: "grouping-state" })).canGroup, true);
});

test("undo after toggle-group puts each tab back in its old group", async () => {
  const b = browser();
  const research = b.addGroup("Research");
  const kept = b.addTab("https://example.com/r", { groupId: research.id });
  const loose = b.addTab("https://example.com/l");
  await b.send({ type: "toggle-group", host: "example.com" });
  assert.equal(b.titleOf(kept.id), "example.com");
  assert.equal(b.groups.has(research.id), false);

  const entry = await b.latestUndo();
  assert.equal(entry.kind, "group");
  await b.send({ type: "undo", id: entry.id });
  assert.equal(b.titleOf(kept.id), "Research");
  assert.equal(b.titleOf(loose.id), null);
  assert.equal([...b.groups.values()].find((g) => g.title === "Research").color, "grey");
});

test("turning auto group off ungroups the domain's group only", async () => {
  const b = browser();
  const research = b.addGroup("Research");
  const kept = b.addTab("https://example.com/r", { groupId: research.id });
  const a = b.addTab("https://example.com/a");
  const other = b.addTab("https://other.org/");
  await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: [] }, host: "example.com" });
  assert.equal(b.titleOf(a.id), "example.com");
  assert.equal(b.titleOf(other.id), "other.org");

  await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: ["example.com"] }, host: "example.com" });
  assert.equal(b.titleOf(a.id), null);
  assert.equal(b.titleOf(kept.id), "Research");
  assert.equal(b.titleOf(other.id), "other.org");
});

test("undo reverses an auto group toggle, setting and tabs", async () => {
  const b = browser();
  const a = b.addTab("https://example.com/a");
  const other = b.addTab("https://other.org/");
  const on = { all: false, include: ["example.com"], exclude: [] };
  await b.send({ type: "set-grouping", grouping: on, host: "example.com" });
  let entry = await b.latestUndo();
  assert.equal(entry.kind, "auto");
  assert.equal(entry.on, true);
  const result = await b.send({ type: "undo", id: entry.id });
  assert.equal(result.on, true);
  assert.equal(b.titleOf(a.id), null);
  assert.deepEqual([...b.chrome.storage.local.data.grouping.include], []);

  await b.send({ type: "set-grouping", grouping: on, host: "example.com" });
  await b.send({ type: "set-grouping", grouping: { ...on, include: [] }, host: "example.com" });
  assert.equal(b.titleOf(a.id), null);
  entry = await b.latestUndo();
  assert.equal(entry.on, false);
  await b.send({ type: "undo", id: entry.id });
  assert.equal(b.titleOf(a.id), "example.com");
  assert.deepEqual([...b.chrome.storage.local.data.grouping.include], ["example.com"]);
  assert.equal(b.titleOf(other.id), null);
});

test("a change from the settings page gets no undo", async () => {
  const b = browser();
  b.addTab("https://example.com/a");
  await b.send({ type: "set-grouping", grouping: { all: true, include: [], exclude: [] } });
  assert.equal(await b.latestUndo(), undefined);
});

test("undo after close-domain puts reopened tabs back in their groups", async () => {
  const b = browser();
  const research = b.addGroup("Research", 1, "blue");
  b.addTab("https://example.com/a", { groupId: research.id });
  b.addTab("https://example.com/b");
  const entry = await b.send({ type: "close-domain", host: "example.com" });
  assert.equal(b.groups.size, 0);
  await b.send({ type: "undo", id: entry.id });
  const reopened = [...b.tabs.values()].sort((x, y) => x.index - y.index);
  assert.equal(b.titleOf(reopened[0].id), "Research");
  assert.equal(b.groups.get(reopened[0].groupId).color, "blue");
  assert.equal(b.titleOf(reopened[1].id), null);
});

test("withAutoGroup edits the list of the active mode", () => {
  const b = browser();
  const sandbox = vm.createContext({ chrome: b.chrome, URL });
  vm.runInContext(source("settings.js"), sandbox);
  const run = (code) => JSON.parse(vm.runInContext(`JSON.stringify(${code})`, sandbox));

  const perDomain = { all: false, include: ["b.com"], exclude: ["x.com"] };
  assert.deepEqual(run(`withAutoGroup(${JSON.stringify(perDomain)}, "a.com", true)`), {
    all: false,
    include: ["a.com", "b.com"],
    exclude: ["x.com"],
  });
  const all = { all: true, include: ["b.com"], exclude: ["x.com"] };
  assert.deepEqual(run(`withAutoGroup(${JSON.stringify(all)}, "x.com", true)`), {
    all: true,
    include: ["b.com"],
    exclude: [],
  });
  assert.equal(run(`autoGroups(${JSON.stringify(all)}, "x.com")`), false);
  assert.equal(run(`hostOf("about:blank")`), null);
  assert.equal(run(`hostOf("https://www.example.com/x")`), "www.example.com");
});

function settingsSandbox() {
  const sandbox = vm.createContext({ chrome: browser().chrome, URL });
  vm.runInContext(source("settings.js"), sandbox);
  return sandbox;
}

test("dupeKeyer treats a pull request's pages and comment links as one page", () => {
  const sandbox = settingsSandbox();
  const keyOf = vm.runInContext("dupeKeyer(DEFAULT_SETTINGS)", sandbox);
  const pr = "github.com/acme/api/pull/412";
  for (const url of [
    "https://github.com/acme/api/pull/412",
    "https://github.com/acme/api/pull/412/files?w=1",
    "https://github.com/acme/api/pull/412/commits/abc123",
    "https://github.com/acme/api/pull/412#issuecomment-9981",
    "http://github.com/acme/api/pull/412/files#diff-1",
  ]) {
    assert.equal(keyOf(url), pr, url);
  }
  assert.notEqual(keyOf("https://github.com/acme/api/pull/413"), pr);
  assert.notEqual(keyOf("https://github.com/acme/api/pulls"), keyOf("https://github.com/acme/api/pulls?q=x"));
  assert.equal(keyOf("https://github.com/acme/api/issues/7#issuecomment-1"), "github.com/acme/api/issues/7");
  assert.equal(keyOf("chrome://settings/"), null);
});

test("dupeKeyer modes decide what tells other URLs apart", () => {
  const sandbox = settingsSandbox();
  const keyer = (mode, patterns = []) =>
    vm.runInContext(`dupeKeyer(${JSON.stringify({ dupeMode: mode, dupePatterns: patterns })})`, sandbox);
  const same = (keyOf, a, b) => keyOf(a) === keyOf(b);

  const exact = keyer("exact");
  assert.ok(same(exact, "https://a.com/x?utm_source=t&b=2&a=1", "https://a.com/x/?a=1&b=2"));
  assert.ok(!same(exact, "https://a.com/x#one", "https://a.com/x#two"));

  const fragment = keyer("fragment");
  assert.ok(same(fragment, "https://a.com/x#one", "https://a.com/x#two"));
  assert.ok(!same(fragment, "https://a.com/#/settings", "https://a.com/#/home"));
  assert.ok(!same(fragment, "https://a.com/x?id=1", "https://a.com/x?id=2"));

  const query = keyer("query");
  assert.ok(same(query, "https://a.com/x?id=1", "https://a.com/x?id=2#top"));
  assert.ok(!same(query, "https://a.com/x", "https://a.com/y"));

  const wild = keyer("exact", ["https://*.atlassian.net/browse/*/"]);
  assert.ok(same(wild, "https://acme.atlassian.net/browse/OPS-1?focused=2", "https://acme.atlassian.net/browse/OPS-1"));
  assert.ok(!same(wild, "https://acme.atlassian.net/browse/OPS-1", "https://acme.atlassian.net/browse/OPS-2"));
  assert.ok(!same(wild, "https://x.acme.atlassian.net/browse/A?q=1", "https://x.acme.atlassian.net/browse/A"));
});

test("close-dupes keeps the chosen tab and undo reopens the others", async () => {
  const b = browser();
  const conversation = b.addTab("https://github.com/acme/api/pull/412");
  const other = b.addTab("https://github.com/acme/api/pull/413");
  const files = b.addTab("https://github.com/acme/api/pull/412/files");
  const comment = b.addTab("https://github.com/acme/api/pull/412#issuecomment-1", { windowId: 2 });

  const result = await b.send({ type: "close-dupes", keepTabId: files.id });
  assert.deepEqual({ ...result }, { closed: 2, pinnedKept: 0 });
  assert.deepEqual([...b.tabs.keys()].sort(), [other.id, files.id].sort());

  const entry = await b.latestUndo();
  assert.equal(entry.kind, "dupes");
  const undone = await b.send({ type: "undo", id: entry.id });
  assert.equal(undone.restored, 2);
  const urls = [...b.tabs.values()].map((t) => t.url).sort();
  assert.deepEqual(urls, [conversation.url, comment.url, other.url, files.url].sort());
});

test("close-dupes never closes a pinned tab unless the setting allows it", async () => {
  const b = browser();
  const pinned = b.addTab("https://example.com/a", { pinned: true });
  const keep = b.addTab("https://example.com/a#x");
  const extra = b.addTab("https://example.com/a#y");

  const result = await b.send({ type: "close-dupes", keepTabId: keep.id });
  assert.deepEqual({ ...result }, { closed: 1, pinnedKept: 1 });
  assert.ok(b.tabs.has(pinned.id));
  assert.ok(!b.tabs.has(extra.id));

  await b.chrome.storage.sync.set({ closePinnedDupes: true });
  await b.send({ type: "close-dupes", keepTabId: keep.id });
  assert.deepEqual([...b.tabs.keys()], [keep.id]);
});

test("close-dupes without a tab keeps the current tab, then a pinned one, then the most recent", async () => {
  const b = browser();
  const old = b.addTab("https://a.com/");
  const recent = b.addTab("https://a.com/#2");
  const current = b.addTab("https://b.com/", { active: true });
  b.addTab("https://b.com/?utm_source=x");
  b.addTab("https://c.com/");
  const pinned = b.addTab("https://c.com/", { pinned: true });
  b.chrome.tabs.onActivated.emit({ tabId: old.id });
  b.chrome.tabs.onActivated.emit({ tabId: recent.id });
  b.chrome.tabs.onActivated.emit({ tabId: current.id });
  await b.settle();

  const result = await b.send({ type: "close-dupes" });
  assert.deepEqual({ ...result }, { closed: 3, pinnedKept: 0 });
  assert.deepEqual([...b.tabs.keys()].sort((x, y) => x - y), [recent.id, current.id, pinned.id]);
});

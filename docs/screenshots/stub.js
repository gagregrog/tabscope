// A fake chrome API with made-up public tabs, so the README screenshots
// hold no browser data. render.sh loads it before the finder's scripts.
// ?state=finder types "tele" in the finder; ?state=domains opens the
// Domains panel.
(() => {
  const state = new URLSearchParams(location.search).get("state");
  const now = Date.now();
  const icon = (letter, bg, fg = "#fff") =>
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><rect width="32" height="32" rx="6" fill="${bg}"/>` +
        `<text x="16" y="23" font-family="Helvetica, Arial, sans-serif" font-weight="700" font-size="20" text-anchor="middle" fill="${fg}">${letter}</text></svg>`,
    );
  const ICONS = {
    "en.wikipedia.org": icon("W", "#6b6b6b"),
    "neovim.io": icon("N", "#4e9a3a"),
    "github.com": icon("G", "#f0f0f0", "#1f2328"),
    "news.ycombinator.com": icon("Y", "#ff6600"),
    "developer.mozilla.org": icon("M", "#1b1b1b"),
    "developer.chrome.com": icon("C", "#1a73e8"),
  };
  let minutes = 0;
  const tab = (id, url, title, windowId, index, extra = {}) => {
    const host = url.startsWith("http") ? new URL(url).hostname : null;
    return { id, url, title, windowId, index, groupId: -1, favIconUrl: ICONS[host], lastAccessed: now - (minutes += 3) * 60000, ...extra };
  };
  const tabs = [
    tab(1, "https://github.com/neovim/neovim", "neovim/neovim: Vim-fork focused on extensibility and usability", 1, 0, { pinned: true }),
    tab(2, "https://en.wikipedia.org/wiki/Telescope", "Telescope - Wikipedia", 1, 1, { groupId: 201 }),
    tab(3, "https://en.wikipedia.org/wiki/Amateur_telescope_making", "Amateur telescope making - Wikipedia", 1, 2, { groupId: 201 }),
    tab(4, "https://github.com/nvim-telescope/telescope.nvim", "nvim-telescope/telescope.nvim: Find, Filter, Preview, Pick. All lua, all the time.", 1, 3, { groupId: 101 }),
    tab(5, "https://github.com/junegunn/fzf", "junegunn/fzf: A command-line fuzzy finder", 1, 4, { groupId: 101 }),
    tab(6, "https://neovim.io/doc/user/lua-guide.html", "Lua-guide - Neovim docs", 1, 5),
    tab(7, "https://news.ycombinator.com/", "Hacker News", 1, 6),
    tab(8, "https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/tabGroups", "tabGroups - Mozilla | MDN", 1, 7),
    tab(9, "https://github.com/nvim-telescope/telescope.nvim/issues", "Issues · nvim-telescope/telescope.nvim", 2, 0, { groupId: 102 }),
    tab(10, "https://developer.chrome.com/docs/extensions/reference/api/tabGroups", "chrome.tabGroups | API | Chrome for Developers", 2, 1),
    tab(11, "https://en.wikipedia.org/wiki/Approximate_string_matching", "Approximate string matching - Wikipedia", 2, 2),
    tab(12, "chrome://newtab/", "New Tab", 2, 3),
    tab(13, "https://github.com/nvim-telescope/telescope.nvim#readme", "nvim-telescope/telescope.nvim: Find, Filter, Preview, Pick. All lua, all the time.", 2, 4),
  ];
  const groups = [
    { id: 101, title: "github.com", windowId: 1 },
    { id: 102, title: "github.com", windowId: 2 },
    { id: 201, title: "en.wikipedia.org", windowId: 1 },
  ];
  const replies = {
    "list-tabs": { tabs, activeId: 7, mru: [2, 4, 6, 9, 3, 5, 10, 13, 11, 8, 1, 12, 7] },
    "grouping-state": {
      canGroup: true,
      reason: null,
      grouping: { all: false, include: ["github.com", "en.wikipedia.org"], exclude: [] },
      pending: [],
      groups,
    },
  };
  window.chrome = {
    runtime: {
      id: "readme",
      getURL: (p) => `chrome-extension://readme/${p}`,
      getManifest: () => ({ name: "Tabscope", permissions: [] }),
      sendMessage: async (msg) => ({ ok: true, result: replies[msg.type] }),
      onMessage: { addListener() {} },
    },
    storage: { sync: { get: async (d) => d }, local: { get: async () => ({}) }, onChanged: { addListener() {} } },
  };
  addEventListener("load", () =>
    setTimeout(() => {
      if (state === "domains") toggleMode();
      else {
        $query.value = "tele";
        $query.dispatchEvent(new Event("input"));
      }
      $query.focus();
    }, 100),
  );
})();

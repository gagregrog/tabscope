// User settings, shared by the picker and the options page.

const DEFAULT_SETTINGS = {
  // 0 accepts any match with the letters in order; 100 requires a perfect
  // match (every letter consecutive, starting at a word boundary).
  strictness: 0,
  // "smart": case-insensitive unless the query has an uppercase letter.
  caseMode: "smart", // "smart" | "ignore" | "respect"
  matchUrls: true,
  // How results are ordered while searching. With no query they are always
  // most recently used first.
  sortBy: "score", // "score" | "recent"
  // What tells duplicate tabs apart for URLs no pattern matches.
  dupeMode: "fragment", // "exact" | "fragment" | "query"
  // URLs that match a pattern are the same page as long as the part the
  // pattern covers is the same. See dupeKeyer.
  dupePatterns: ["github.com/*/*/pull/*", "github.com/*/*/issues/*"],
  closePinnedDupes: false,
};

async function loadSettings() {
  try {
    return await chrome.storage.sync.get(DEFAULT_SETTINGS);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

// Auto group choices, shared by the background script, the picker and the
// options page. "all" groups every domain except those in "exclude";
// otherwise only the domains in "include" are grouped. Kept in
// storage.local, as sync caps one item at 8 KB and these lists can grow.
const DEFAULT_GROUPING = { all: false, include: [], exclude: [] };

async function loadGrouping() {
  try {
    const { grouping } = await chrome.storage.local.get("grouping");
    return { ...DEFAULT_GROUPING, ...grouping };
  } catch {
    return { ...DEFAULT_GROUPING };
  }
}

function saveGrouping(grouping) {
  return chrome.storage.local.set({ grouping });
}

function autoGroups(grouping, host) {
  return grouping.all ? !grouping.exclude.includes(host) : grouping.include.includes(host);
}

// Returns the grouping with `host` auto grouped or not. Under "all" this
// edits the exclusions, so each mode keeps its own list.
function withAutoGroup(grouping, host, on) {
  const key = grouping.all ? "exclude" : "include";
  const add = grouping.all ? !on : on;
  const list = grouping[key].filter((h) => h !== host);
  if (add) list.push(host);
  return { ...grouping, [key]: list.sort() };
}

// The hostname of an http(s) URL, or null for system pages.
function hostOf(url) {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "http:" || protocol === "https:" ? hostname : null;
  } catch {
    return null;
  }
}

// Duplicate tabs, shared by the background script, the picker and the
// options page.

const TRACKING_PARAM = /^(utm_\w+|fbclid|gclid|gbraid|wbraid|dclid|msclkid|mc_cid|mc_eid|igshid|yclid|_hsenc|_hsmi)$/i;

// "github.com/*/*/pull/*" → { host: ["github", "com"], path: ["*", "*", "pull", "*"] }.
// A scheme and a trailing slash are ignored.
function parseDupePattern(pattern) {
  const [host, ...path] = pattern
    .trim()
    .replace(/^[a-z]+:\/\//i, "")
    .split("/");
  if (!host) return null;
  return { host: host.toLowerCase().split("."), path: path.filter(Boolean) };
}

const segmentsMatch = (pattern, parts) =>
  pattern.length <= parts.length && pattern.every((p, i) => p === "*" || p === parts[i]);

// Returns a function that maps a URL to a key that duplicate tabs share, or
// null for system pages. A URL that matches a pattern keys on the host and
// the path segments the pattern covers; the rest of the URL is ignored. In
// a pattern, `*` matches one hostname label or one path segment. Other URLs
// key on the whole URL minus tracking parameters, with these modes:
// - "exact": nothing else is ignored.
// - "fragment": the #fragment is ignored, unless it holds a "/", as the
//   routes of single-page apps (#/settings, #!/home, #inbox/abc) do.
// - "query": the query is ignored as well.
function dupeKeyer({ dupeMode, dupePatterns }) {
  const patterns = dupePatterns.map(parseDupePattern).filter(Boolean);
  return (url) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return null;
    }
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    const labels = u.host.split(".");
    const segments = u.pathname.split("/").filter(Boolean);
    for (const { host, path } of patterns) {
      if (host.length === labels.length && segmentsMatch(host, labels) && segmentsMatch(path, segments)) {
        return [u.host, ...segments.slice(0, path.length)].join("/");
      }
    }
    const params = [...u.searchParams]
      .filter(([name]) => !TRACKING_PARAM.test(name))
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    const query =
      dupeMode === "query" || !params.length
        ? ""
        : `?${params.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join("&")}`;
    const hash = dupeMode === "exact" || u.hash.includes("/") ? u.hash : "";
    return [u.host, ...segments].join("/") + query + hash;
  };
}

const tabUrl = (tab) => tab.pendingUrl || tab.url || "";

// Groups tabs that share a key. Returns only the sets of two or more, each
// in the order of `tabs`.
function duplicateSets(tabs, settings) {
  const keyOf = dupeKeyer(settings);
  const byKey = new Map();
  for (const tab of tabs) {
    const key = keyOf(tabUrl(tab));
    if (key === null) continue;
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key).push(tab);
  }
  return [...byKey.values()].filter((set) => set.length > 1);
}

// The tab that stays when a whole set is cleared: the tab you are on, then
// a pinned tab, then the most recently used one. `rankOf` gives a tab's
// place in the most-recently-used order.
function pickKeeper(set, activeId, rankOf) {
  return (
    set.find((t) => t.id === activeId) ??
    [...set].sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || rankOf(a) - rankOf(b))[0]
  );
}

// The tabs of `set` that close when `keeper` stays.
function dupesToClose(set, keeper, closePinned) {
  return set.filter((t) => t.id !== keeper.id && (closePinned || !t.pinned));
}

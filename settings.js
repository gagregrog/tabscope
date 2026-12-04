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

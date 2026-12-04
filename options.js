// Settings form, saved as you change it, with a live preview against your
// open tabs so you can see what the strictness slider keeps and drops.

const PREVIEW_LIMIT = 20;

const $ = (id) => document.getElementById(id);
const $strictness = $("strictness");
const $tryQuery = $("tryQuery");

let settings = DEFAULT_SETTINGS;
let grouping = DEFAULT_GROUPING;
let entries = [];
let savedTimer = 0;

function strictnessHelp(value) {
  if (value === 0) return "Any tab whose title or URL contains your letters in order.";
  if (value < 50) return "Drops matches whose letters are strewn across a long title or URL.";
  if (value < 75) return "Letters should be mostly together or at word starts. Removes most noise.";
  if (value < 100) return "Only close-to-exact matches: consecutive letters at the start of words.";
  return "Exact: your letters must appear together, starting at a word.";
}

function showSaved() {
  $("saved").textContent = "Saved";
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => ($("saved").textContent = ""), 1200);
}

async function save(patch) {
  Object.assign(settings, patch);
  await chrome.storage.sync.set(patch);
  showSaved();
  renderTry();
}

const tabs = (n) => `${n} tab${n === 1 ? "" : "s"}`;

// What a grouping change did to the open tabs, and whether there is a problem.
function groupingResult(reply) {
  if (!reply?.ok) return [`Not saved: ${reply?.error ?? "the background script did not answer."}`, true];
  const { canGroup, reason, grouped, ungrouped, kept, lone, failed, error } = reply.result;
  if (!canGroup) {
    showUnsupported(reason);
    return [`Saved, but no tabs moved. ${reason}`, true];
  }
  const parts = [
    grouped && `Grouped ${tabs(grouped)}.`,
    ungrouped && `Ungrouped ${tabs(ungrouped)}.`,
    kept && `Left ${tabs(kept)} in groups you named.`,
    lone && `Left ${tabs(lone)} ungrouped: this browser can't make a group of one tab.`,
  ];
  const text = parts.filter(Boolean).join(" ") || "No tabs needed to move.";
  if (failed) return [`${text} Couldn't group ${tabs(failed)}: ${error}`, true];
  return [text, false];
}

// The background script saves the choices and groups tabs to match.
async function updateGrouping(next) {
  grouping = next;
  renderGrouping();
  const $result = $("groupingResult");
  $result.textContent = "Grouping tabs…";
  $result.classList.remove("problem");
  const reply = await chrome.runtime.sendMessage({ type: "set-grouping", grouping }).catch((err) => ({
    ok: false,
    error: err.message,
  }));
  const [text, problem] = groupingResult(reply);
  $result.textContent = text;
  $result.classList.toggle("problem", problem);
  if (reply?.ok) showSaved();
}

function renderHosts(key) {
  const list = $(key);
  const hosts = grouping[key];
  if (!hosts.length) {
    const li = document.createElement("li");
    li.className = "help";
    li.textContent = "None";
    list.replaceChildren(li);
    return;
  }
  list.replaceChildren(
    ...hosts.map((host) => {
      const li = document.createElement("li");
      const name = document.createElement("span");
      name.className = "host";
      name.textContent = host;
      const remove = document.createElement("button");
      remove.type = "button";
      remove.textContent = "Remove";
      remove.setAttribute("aria-label", `Remove ${host}`);
      remove.addEventListener("click", () =>
        updateGrouping({ ...grouping, [key]: grouping[key].filter((h) => h !== host) }),
      );
      li.append(name, remove);
      return li;
    }),
  );
}

function renderGrouping() {
  $("groupAll").checked = grouping.all;
  $("includeField").classList.toggle("inactive", grouping.all);
  $("excludeField").classList.toggle("inactive", !grouping.all);
  $("includeHelp").textContent = grouping.all
    ? 'Not used while "Auto group every domain" is on.'
    : "Add a domain with ^a in the finder's Domains panel (^g).";
  $("excludeHelp").textContent = grouping.all
    ? "Exclude a domain with ^a in the finder's Domains panel (^g)."
    : 'Used only while "Auto group every domain" is on.';
  renderHosts("include");
  renderHosts("exclude");
}

async function initGrouping() {
  grouping = await loadGrouping();
  renderGrouping();
  const reply = await chrome.runtime.sendMessage({ type: "grouping-state" });
  if (reply?.ok && !reply.result.canGroup) showUnsupported(reply.result.reason);
  else if (!reply?.ok) showUnsupported(null);
}

// Hides the grouping fields and says why grouping is off.
function showUnsupported(reason) {
  $("grouping").classList.add("unsupported");
  $("groupingUnsupported").hidden = false;
  if (reason) $("groupingUnsupported").textContent = reason;
}

function renderStrictness() {
  $("strictnessValue").textContent = String(settings.strictness);
  $("strictnessHelp").textContent = strictnessHelp(settings.strictness);
}

// Shows the loose matches, marking the ones the current strictness drops.
function renderTry() {
  const terms = $tryQuery.value.trim().split(/\s+/).filter(Boolean);
  const list = $("tryResults");
  if (!terms.length) {
    list.replaceChildren();
    $("tryCount").textContent = `${entries.length} open tabs.`;
    return;
  }
  const loose = { ...settings, strictness: 0 };
  const minQuality = settings.strictness / 100;
  const matches = entries
    .map((e) => scoreEntry(e, terms, loose))
    .filter(Boolean)
    .sort((a, b) => b.score - a.score);
  const kept = matches.filter((m) => m.quality >= minQuality || minQuality === 0).length;
  $("tryCount").textContent = `${kept} of ${matches.length} matching tabs kept at strictness ${settings.strictness}.`;

  list.replaceChildren(
    ...matches.slice(0, PREVIEW_LIMIT).map((m) => {
      const li = document.createElement("li");
      if (minQuality > 0 && m.quality < minQuality) li.className = "dropped";
      const quality = document.createElement("span");
      quality.className = "quality";
      quality.textContent = String(Math.max(0, Math.round(m.quality * 100)));
      const title = document.createElement("span");
      title.className = "title";
      title.textContent = m.entry.title;
      const url = document.createElement("span");
      url.className = "url";
      url.textContent = m.entry.url;
      li.append(quality, title, url);
      return li;
    }),
  );
}

async function renderShortcuts() {
  const commands = await chrome.commands.getAll();
  const dl = $("shortcuts");
  dl.replaceChildren();
  for (const c of commands) {
    const dt = document.createElement("dt");
    dt.textContent = c.name === "_execute_action" ? "Open the toolbar popup" : c.description;
    const dd = document.createElement("dd");
    dd.textContent = c.shortcut || "Not set";
    if (!c.shortcut) dd.className = "unset";
    dl.append(dt, dd);
  }
}

function renderDupes() {
  $("dupePatterns").value = settings.dupePatterns.join("\n");
  $("dupeMode").value = settings.dupeMode;
  $("closePinnedDupes").checked = settings.closePinnedDupes;
  const sets = duplicateSets(entries.map((e) => e.tab), settings);
  const extra = sets.reduce((n, set) => n + set.length - 1, 0);
  $("dupeCount").textContent = extra
    ? `Your open tabs have ${extra} duplicate${extra === 1 ? "" : "s"} of ${sets.length} page${sets.length === 1 ? "" : "s"}.`
    : "Your open tabs have no duplicates.";
}

async function saveDupes(patch) {
  await save(patch);
  renderDupes();
}

async function init() {
  settings = await loadSettings();
  $strictness.value = String(settings.strictness);
  $("caseMode").value = settings.caseMode;
  $("matchUrls").checked = settings.matchUrls;
  document.querySelector(`input[name="sortBy"][value="${settings.sortBy}"]`).checked = true;
  renderStrictness();

  const self = chrome.runtime.getURL("");
  entries = (await chrome.tabs.query({})).filter((t) => !(t.url || "").startsWith(self)).map(tabEntry);
  renderTry();
  renderDupes();
  renderShortcuts();
  initGrouping();
}

$strictness.addEventListener("input", () => {
  settings.strictness = Number($strictness.value);
  renderStrictness();
  renderTry();
});
$strictness.addEventListener("change", () => save({ strictness: Number($strictness.value) }));
$("caseMode").addEventListener("change", (e) => save({ caseMode: e.target.value }));
$("matchUrls").addEventListener("change", (e) => save({ matchUrls: e.target.checked }));
document.querySelectorAll('input[name="sortBy"]').forEach((radio) =>
  radio.addEventListener("change", (e) => save({ sortBy: e.target.value })),
);
$tryQuery.addEventListener("input", renderTry);
$("dupePatterns").addEventListener("change", (e) =>
  saveDupes({ dupePatterns: e.target.value.split("\n").map((p) => p.trim()).filter(Boolean) }),
);
$("dupeMode").addEventListener("change", (e) => saveDupes({ dupeMode: e.target.value }));
$("closePinnedDupes").addEventListener("change", (e) => saveDupes({ closePinnedDupes: e.target.checked }));
$("groupAll").addEventListener("change", (e) => updateGrouping({ ...grouping, all: e.target.checked }));
// The finder's Domains panel can change the lists while this page is open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === "local" && changes.grouping) {
    grouping = { ...DEFAULT_GROUPING, ...changes.grouping.newValue };
    renderGrouping();
  }
});
$("editShortcuts").addEventListener("click", () => {
  // Firefox only opens its shortcut page through this API.
  if (chrome.commands.openShortcutSettings) chrome.commands.openShortcutSettings();
  else chrome.tabs.create({ url: "chrome://extensions/shortcuts" });
});
// Shortcut changes happen on another page; refresh when we come back.
window.addEventListener("focus", renderShortcuts);

init();

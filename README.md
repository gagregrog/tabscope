# Tabscope

Fuzzy-find your open tabs by title or URL, in a telescope.nvim-style picker. Also lets you jump back to your previous tab, walk back and forward through recently used tabs, close duplicate tabs, and group or close tabs by domain. Works in Brave, Chrome and other Chromium browsers, and in Firefox 140+.

![The Tabscope finder: a search box with the query "tele", a list of matching tabs with the matched letters highlighted, and a preview of the selected tab](docs/finder.png)

## Install

1. Open `brave://extensions` (or `chrome://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. The default hotkeys below are set on install. Change them at `brave://extensions/shortcuts`.

### Firefox

1. Run `./build.sh firefox` (needs Python 3). It writes `tabscope.xpi`.
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and pick `tabscope.xpi`.
3. Firefox keeps the add-on until it restarts. Change hotkeys at `about:addons` → gear menu → **Manage Extension Shortcuts**.

Zen, Firefox Developer Edition and Nightly can keep an unsigned xpi: set `xpinstall.signatures.required` to `false` in `about:config`, then use `about:addons` → gear menu → **Install Add-on From File…**. Release Firefox ignores that setting.

Add `--dev` (`./build.sh firefox --dev`) to build `tabscope-dev.xpi`. It is named "Tabscope (dev)", and its finder has a green outline, so you can tell it apart from an installed release.

`./build.sh chrome --dev` also writes `dist/chrome-dev/`. Load that folder with **Load unpacked**. After a change, rebuild and click **Reload** on the extensions page.

The build takes `manifest.json`, applies the overrides in `firefox-manifest.json` (an event-page background and the Gecko add-on ID) and drops the `favicon` permission. Firefox has no favicon endpoint, so the picker shows the icon each tab reports. A permanent install needs a build signed through addons.mozilla.org.

## Hotkeys

| Default (macOS) | Default (Windows/Linux) | Action |
| --- | --- | --- |
| `⌃⇧F` | `Alt+Shift+F` | Open the tab finder |
| `⌃⇧P` | `Alt+Shift+P` | Swap to the previous tab (press again to swap back) |
| `⌃H` | `Alt+Shift+H` | Walk back through recently used tabs |
| `⌃L` | `Alt+Shift+L` | Walk forward again |

The defaults avoid every shortcut in Brave's menus, because the browser silently skips a default that clashes with one of its own shortcuts. You can still set a clashing key such as `⌘⇧F` by hand on the shortcuts page, and it then overrides the browser's.

The swap works like vim's alternate file (`Ctrl-^`), and the walk like its jumplist, on vim's left/right keys. Walking back steps through your tabs in most-recently-used order without reshuffling that order, so repeated presses keep going further back. Opening a tab any other way ends the walk, and the tab you stopped on counts as visited.

## Finder keys

| Key | Action |
| --- | --- |
| type | fuzzy filter (space-separated terms must all match) |
| `↓` `^n` `^j` / `↑` `^p` `^k` | move selection |
| `PgDn` / `PgUp` | move by 10 |
| `⏎` / click | switch to the tab (and focus its window) |
| `^d` / `⌥d` | close the selected tab |
| `^x` | close the selected tab's duplicates (see [Duplicates](#duplicates)) |
| `^⇧x` | close every duplicate tab |
| `^e` | show or hide the list of all duplicates |
| `^z` | undo the latest duplicates close |
| `^u` | clear the query |
| `^g` | switch to the Domains panel |
| `^,` | open settings |
| `esc` / `^c` / hotkey again | quit |

With an empty query, tabs are listed most recently used first and the current tab goes last, so the hotkey followed by `⏎` takes you back to your previous tab.

## Duplicates

Tabs of the same page are duplicates. A tab with duplicates gets a `×3` tag in the finder, and its preview lists the others with their windows and groups. A line at the bottom of the results counts the duplicates in all tabs. Click the count, or press `^e`, to list every set of duplicates there. The list marks the tab each set keeps and the tabs that close. Click a tab in the list to switch to it.

- `^x` keeps the selected tab and closes its duplicates. Select the tab you want to keep first.
- `^⇧x` clears every set of duplicates. Each set keeps the tab you are on, else a pinned tab, else the most recently used tab.
- `^z` reopens the closed tabs in their old places and groups, for 10 seconds. Until then, the line at the bottom of the results offers the undo.

Pinned tabs never close as duplicates, unless you turn on **Close pinned duplicates** in the settings.

**Same page.** Settings decide when two URLs are the same page:

- **Same-page patterns.** A URL that matches a pattern is the same page as every URL that matches the same part. The rest of the URL is ignored. `*` matches one path segment or one part of the hostname. The defaults, `github.com/*/*/pull/*` and `github.com/*/*/issues/*`, make a pull request's conversation, files, commits and comment links one page. Add your own, such as `*.atlassian.net/browse/*`.
- **Other URLs** match exactly, up to the `#fragment` (the default), or up to the `?query`. Tracking parameters such as `utm_source` and `fbclid` never count, and the order of query parameters does not count. A fragment that holds a `/`, such as `#/settings`, is a page of a web app, so it always counts.

## Domains panel

Press `^g` in the finder, or click the button next to the gear, to list your open tabs by hostname. Domains are sorted by tab count. System pages (`chrome://`, `about:` and others) share one row.

![The Domains panel: open tabs listed by domain with tab counts and auto tags, and a preview of github.com showing its auto group state and its tabs in each window](docs/domains.png)

| Key | Action |
| --- | --- |
| type | fuzzy filter the domains |
| `⏎` / click | group the domain's tabs, or ungroup them when all are grouped |
| `^a` | turn auto grouping on or off for the domain (see [Auto grouping](#auto-grouping)) |
| `^d` / `⌥d` | close all of the domain's tabs |
| `^z` | undo the latest group, ungroup, auto group change or close (on a closed domain: reopen its tabs) |
| `^g` | back to the finder |

**Group** puts the domain's unpinned tabs in a native tab group titled with the hostname, one group per window. An existing group with that title is reused. When all of the domain's unpinned tabs are in its groups already, it ungroups them instead. Pinned tabs stay pinned. Subdomains are separate domains. Group acts once: tabs of the domain that open later stay out of the group. Auto grouping keeps the group up to date.

**Close all** closes the domain's tabs in every window.

**Undo**: for 10 seconds after each action, `^z` reverses it. A click on the orange `undo` tag of a closed domain, or on `^z undo` in the status line, does the same. After a group, an ungroup or an auto group change, each tab goes back to the group it was in, and the auto group setting goes back too. After a close, the tabs reopen at their old positions and in their old groups. The background script keeps the undo, so it still works after the picker closes. Some system pages can't be reopened by an extension. Changes on the settings page have no undo.

### Auto grouping

Auto grouping keeps each chosen domain's tabs in a tab group titled with the hostname, one group per window. An auto grouped domain shows an `auto` tag in the panel.

**Which domains.** The settings page has two modes, and each mode keeps its own list:

- **Per domain** (the default): only the domains in the "Auto grouped domains" list are auto grouped. `^a` adds the selected domain to the list or removes it.
- **Auto group every domain**: all domains are auto grouped except the ones in the "Never auto group" list. `^a` adds the selected domain to that list or removes it.

You add domains with `^a` in the panel. The settings page shows both lists and can remove domains from them. The lists are stored locally, not synced.

**When it runs.** A tab joins its domain's group when it opens, navigates, is unpinned or moves to another window. When you turn a domain on, its open tabs join at once. At browser start, and when the extension is installed, updated or reloaded, Tabscope checks every open tab.

**What it leaves alone.** Pinned tabs, system pages, and tabs in your own groups. Tabscope treats a group as its own only when its title is a hostname, such as `github.com`. It moves a tab out of such a group when the tab navigates to another domain. It never moves a tab out of any other group.

**Turning it off.** When a domain stops being auto grouped, its tabs leave the group titled with its hostname. Turning off "Auto group every domain" does this for every domain the per-domain list doesn't include. This includes groups you made with `⏎`. In the panel, `^z` undoes the change. Changes on the settings page have no undo.

**Ungrouping an auto grouped domain.** `⏎` ungroups its tabs, but auto grouping puts each tab back when it next loads or navigates. Press `^a` first to stop auto grouping.

**Reports.** After each change, the settings page says how many tabs it grouped and ungrouped, and why tabs did not move: they are in one of your own groups, or the browser can't make a group of one tab.

### Browser support

Grouping needs native tab groups: Chrome, Brave and other Chromium browsers, or Firefox 142+. In other browsers the panel offers only close and undo. Vivaldi keeps no group of a single tab, so there a domain with one tab in a window stays ungrouped until a second tab of that domain opens. A tab group call that takes more than 5 seconds fails, and the panel shows the error. Arc exposes the tab-group API but never answers it; after three timeouts in a row, grouping stays off until the browser restarts.

## Settings

Click the gear in the finder's search box, press `^,`, or right-click the toolbar icon and choose **Options**.

- **Strictness** (0–100): each search term gets a quality score, where 100 means its letters are consecutive and start at a word. Terms scoring below the strictness are dropped. 0 keeps any match with the letters in order. Around 60 drops most scattered matches.
- **Case**: smart (ignore case unless you type a capital), always ignore, or always match.
- **Match URLs**: search URLs as well as titles.
- **Order while searching**: best match, or most recently used.
- **Auto group every domain**, and the lists of auto grouped and never auto grouped domains. See [Auto grouping](#auto-grouping).
- **Duplicates**: same-page patterns, how other URLs match, and whether pinned duplicates close. See [Duplicates](#duplicates).

The settings page has a live preview against your open tabs, showing each match's quality and crossing out the ones your strictness drops.

## How it works

- The finder hotkey injects `overlay.js` into the current page. It adds a full-screen iframe of `palette.html`, so page CSS and scripts can't interfere with the picker.
- On pages that extensions can't script (`brave://`, the new tab page, the Web Store, PDFs), the picker opens as the toolbar popup instead.
- `background.js` keeps the most-recently-used tab list across all windows. It drives the finder's ordering, the swap and the walk.
- `background.js` also groups and closes tabs for the Domains panel (`domains.js`), and runs auto grouping.
- `fuzzy.js` is an fzf-style scorer. It gives bonuses for matches at word boundaries, at camelCase humps and in consecutive runs, and penalties for gaps.

## Tests

`node --test` runs the tests in `tests/`. They load `settings.js` and `background.js` against a fake browser API and cover grouping, auto grouping, duplicate matching, close and undo.

## Releasing

`version` in `manifest.json` is the release version. Tags are `v` plus that version. Releases are cut from a clean `main` and need `gh` logged in and Node (for `npx`). Run all three steps on the same machine: each step needs the tag and the files of the step before it.

1. `./release.sh prepare` bumps the patch version (`prepare minor` or `prepare major` for the others), commits, tags it and builds `dist/tabscope-<version>.zip` and `dist/tabscope-<version>-unsigned.xpi`. Nothing is pushed.
2. `./release.sh sign` sends the unsigned xpi to addons.mozilla.org on the unlisted channel with [web-ext](https://github.com/mozilla/web-ext). It waits for Mozilla to sign it, usually a few minutes, and saves `dist/tabscope-<version>.xpi`.
3. `./release.sh publish` releases the version tagged at `HEAD`. It checks that the xpi is signed and has the right version, pushes `main` and the tag, and creates the GitHub release with the zip and the signed xpi. To publish an xpi you signed by hand, give its path: `./release.sh publish <signed.xpi>`.

**AMO API key.** `sign` needs an API key from addons.mozilla.org: Developer Hub → Tools → Manage API Keys. Put the JWT issuer in `WEB_EXT_API_KEY` and the JWT secret in `WEB_EXT_API_SECRET`. Keep them out of the repo, for example in your keychain:

```sh
security add-generic-password -a "$USER" -s tabscope-amo-key -w '<JWT issuer>'
security add-generic-password -a "$USER" -s tabscope-amo-secret -w '<JWT secret>'
WEB_EXT_API_KEY="$(security find-generic-password -s tabscope-amo-key -w)" \
WEB_EXT_API_SECRET="$(security find-generic-password -s tabscope-amo-secret -w)" \
./release.sh sign
```

Mozilla accepts each version once. If `sign` fails after the upload, for example on a timeout, download the signed xpi from the Developer Hub and pass its path to `publish`. If Mozilla rejects the xpi, discard the release (`prepare` prints how) and prepare the next version.

When the finder's look changes, run `docs/screenshots/render.sh` before `prepare` and commit the new images. It renders the real `palette.html` in headless Chrome against the made-up tabs in `docs/screenshots/stub.js`, so the images hold no browser data, and writes `docs/finder.png` and `docs/domains.png`. Set `CHROME` to a Chrome or Chromium binary if the script finds none.

## Credits

Inspired by [telescope.nvim](https://github.com/nvim-telescope/telescope.nvim) for the picker and [fzf](https://github.com/junegunn/fzf) for the matching.

## License

[MIT](LICENSE)

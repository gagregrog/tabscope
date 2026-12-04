# Tabscope

Fuzzy-find your open tabs by title or URL, in a telescope.nvim-style picker. Also lets you jump back to your previous tab, walk back and forward through recently used tabs, and group or close tabs by domain. Works in Brave, Chrome and other Chromium browsers, and in Firefox 140+.

![The Tabscope finder: a search box with the query "tele", a list of matching tabs with the matched letters highlighted, and a preview of the selected tab](docs/finder.png)

## Install

1. Open `brave://extensions` (or `chrome://extensions`) and turn on **Developer mode**.
2. Click **Load unpacked** and pick this folder.
3. The default hotkeys below are set on install. Change them at `brave://extensions/shortcuts`.

### Firefox

1. Run `./build.sh firefox` (needs Python 3). It writes `tabscope.xpi`.
2. Open `about:debugging#/runtime/this-firefox`, click **Load Temporary Add-on** and pick `tabscope.xpi`.
3. Firefox keeps the add-on until it restarts. Change hotkeys at `about:addons` → gear menu → **Manage Extension Shortcuts**.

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
| `^u` | clear the query |
| `^g` | switch to the Domains panel |
| `^,` | open settings |
| `esc` / `^c` / hotkey again | quit |

With an empty query, tabs are listed most recently used first and the current tab goes last, so the hotkey followed by `⏎` takes you back to your previous tab.

## Domains panel

Press `^g` in the finder, or click the button next to the gear, to list your open tabs by hostname. Domains are sorted by tab count. System pages (`chrome://`, `about:` and others) share one row.

| Key | Action |
| --- | --- |
| type | fuzzy filter the domains |
| `⏎` / click | group the domain's tabs, or ungroup them when all are grouped |
| `^a` | turn auto grouping on or off for the domain |
| `^d` / `⌥d` | close all of the domain's tabs |
| `^z` | undo the latest group, auto group or close (on a closed domain: reopen its tabs) |
| `^g` | back to the finder |

**Group** puts the domain's unpinned tabs in a native tab group titled with the hostname, one group per window. An existing group with that title is reused. When all of the domain's unpinned tabs are in its groups already, it ungroups them instead. Pinned tabs stay pinned. Subdomains are separate domains.

**Auto group** groups a domain's tabs as they open, navigate or move to another window. It also groups the tabs already open. An auto-grouped domain shows an `auto` tag. Auto grouping never takes a tab out of a group you made by hand; it only moves tabs between groups titled with a hostname. Turning auto group off for a domain ungroups its tabs from the group titled with its hostname. This also applies to changes on the settings page.

**Close all** closes the domain's tabs in every window.

**Undo**: for 10 seconds after each action, `^z` reverses it. A click on the orange `undo` tag of a closed domain, or on `^z undo` in the status line, does the same. After a group or an auto group change, each tab goes back to the group it was in, and the auto group setting goes back too. After a close, the tabs reopen at their old positions and in their old groups. The background script keeps the undo, so it still works after the picker closes. Some system pages can't be reopened by an extension. Changes on the settings page have no undo.

Grouping needs native tab groups: Chrome, Brave and other Chromium browsers, or Firefox 142+. In other browsers the panel offers only close and undo. Vivaldi keeps no group of a single tab, so there a domain with one tab in a window stays ungrouped until a second tab of that domain opens. A tab group call that takes more than 5 seconds fails, and the panel shows the error. Arc exposes the tab-group API but never answers it; after three timeouts in a row, grouping stays off until the browser restarts.

## Settings

Click the gear in the finder's search box, press `^,`, or right-click the toolbar icon and choose **Options**.

- **Strictness** (0–100): each search term gets a quality score, where 100 means its letters are consecutive and start at a word. Terms scoring below the strictness are dropped. 0 keeps any match with the letters in order. Around 60 drops most scattered matches.
- **Case**: smart (ignore case unless you type a capital), always ignore, or always match.
- **Match URLs**: search URLs as well as titles.
- **Order while searching**: best match, or most recently used.

- **Auto group every domain**: auto group all domains except the ones you exclude. Turned off, only the domains you choose are auto grouped. The settings page lists both sets, and you can remove domains there. After each change it reports how many tabs it grouped and ungrouped, and why tabs did not move. Each mode keeps its own list. The lists are stored locally, not synced.

The settings page has a live preview against your open tabs, showing each match's quality and crossing out the ones your strictness drops.

## How it works

- The finder hotkey injects `overlay.js` into the current page. It adds a full-screen iframe of `palette.html`, so page CSS and scripts can't interfere with the picker.
- On pages that extensions can't script (`brave://`, the new tab page, the Web Store, PDFs), the picker opens as the toolbar popup instead.
- `background.js` keeps the most-recently-used tab list across all windows. It drives the finder's ordering, the swap and the walk.
- `background.js` also groups and closes tabs for the Domains panel (`domains.js`), and runs auto grouping.
- `fuzzy.js` is an fzf-style scorer. It gives bonuses for matches at word boundaries, at camelCase humps and in consecutive runs, and penalties for gaps.

## Tests

`node --test` runs the tests in `tests/`. They load `settings.js` and `background.js` against a fake browser API and cover grouping, auto grouping, close and undo.

## Releasing

`version` in `manifest.json` is the release version. Tags are `v` plus that version. Releases are cut from a clean `main` and need `gh` logged in.

1. `./release.sh prepare` bumps the patch version (`prepare minor` or `prepare major` for the others), commits, tags it and builds `dist/tabscope-<version>.zip` and `dist/tabscope-<version>-unsigned.xpi`. Nothing is pushed.
2. Upload the unsigned xpi to addons.mozilla.org and download the signed copy.
3. `./release.sh publish <signed.xpi>` releases the version tagged at `HEAD`. It checks that the xpi is signed and has the right version, pushes `main` and the tag, and creates the GitHub release with the zip and the signed xpi.

## Credits

Inspired by [telescope.nvim](https://github.com/nvim-telescope/telescope.nvim) for the picker and [fzf](https://github.com/junegunn/fzf) for the matching. The Domains panel ports the features of guy-tab-ieri.

## License

[MIT](LICENSE)

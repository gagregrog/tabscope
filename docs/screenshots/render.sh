#!/usr/bin/env bash
# Renders the README screenshots from the real finder files and the fake
# browser data in stub.js. Usage: docs/screenshots/render.sh
# Writes docs/finder.png and docs/domains.png at 1280x600, 2x scale.
# Set CHROME to a Chrome or Chromium binary if none is found.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
repo="$(cd "$here/../.." && pwd)"

find_chrome() {
  [[ -n "${CHROME:-}" ]] && { echo "$CHROME"; return; }
  local candidate
  for candidate in \
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
    "/Applications/Chromium.app/Contents/MacOS/Chromium" \
    "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser" \
    "$HOME"/Library/Caches/ms-playwright/chromium-*/chrome-mac*/"Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing" \
    "$(command -v google-chrome || true)" \
    "$(command -v chromium || true)" \
    "$(command -v chromium-browser || true)"; do
    [[ -n "$candidate" && -x "$candidate" ]] && { echo "$candidate"; return; }
  done
  echo "error: no Chrome or Chromium found; set CHROME" >&2
  exit 1
}

chrome="$(find_chrome)"
work="$(mktemp -d "${TMPDIR:-/tmp}/tabscope-screenshots.XXXXXX")"

# Deletes only the directory mktemp made, which holds the harness page and
# Chrome's throwaway profile.
cleanup() {
  [[ -d "$work" && "$(basename "$work")" == tabscope-screenshots.?????? ]] || return 0
  rm -rf -- "$work"
}
trap cleanup EXIT

# The real palette.html, with stub.js loaded first and a plain page behind
# the finder.
python3 - "$repo" "$here" "$work" <<'PY'
import sys
from pathlib import Path
repo, here, work = sys.argv[1:]
html = (Path(repo) / "palette.html").read_text()
head = (
    f'<base href="file://{repo}/" />\n'
    f'<script src="file://{here}/stub.js"></script>\n'
    "<style>html { background: #f3f3f3 linear-gradient(#fbfbfb 0 56px, #dcdcdc 56px 57px, transparent 57px); }</style>\n"
)
assert html.count("<head>") == 1, "palette.html must have one <head>"
(Path(work) / "harness.html").write_text(html.replace("<head>", "<head>\n" + head, 1))
PY

for state in finder domains; do
  "$chrome" --headless=new --disable-gpu --hide-scrollbars --allow-file-access-from-files \
    --user-data-dir="$work/profile" --window-size=1280,600 --force-device-scale-factor=2 \
    --virtual-time-budget=3000 --screenshot="$repo/docs/$state.png" \
    "file://$work/harness.html?mode=overlay&state=$state" 2>/dev/null
  echo "Wrote docs/$state.png"
done

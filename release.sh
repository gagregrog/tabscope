#!/usr/bin/env bash
# Three-step release. Run all three on one machine.
#
#   ./release.sh prepare [patch|minor|major]
#     Bumps the manifest version (patch by default), commits, tags it and
#     builds dist/tabscope-<version>.zip and
#     dist/tabscope-<version>-unsigned.xpi. Nothing leaves this machine.
#
#   ./release.sh sign
#     Sends the unsigned xpi to addons.mozilla.org on the unlisted channel,
#     waits for Mozilla to sign it, and saves dist/tabscope-<version>.xpi.
#     Needs Node (for npx) and an AMO API key in WEB_EXT_API_KEY and
#     WEB_EXT_API_SECRET.
#
#   ./release.sh publish [signed.xpi]
#     Releases the version that prepare tagged at HEAD. Checks the signed
#     xpi (dist/tabscope-<version>.xpi by default), pushes main and the
#     tag, and creates the GitHub release with the zip and the signed xpi.
set -euo pipefail
cd "$(dirname "$0")"

die() { echo "error: $*" >&2; exit 1; }

usage() {
  echo "Usage: $0 prepare [patch|minor|major]" >&2
  echo "       $0 sign" >&2
  echo "       $0 publish [signed.xpi]" >&2
  exit 1
}

manifest_version() {
  python3 -c 'import json,sys; print(json.load(sys.stdin)["version"])'
}

# The version that prepare tagged at HEAD.
tagged_version() {
  local version
  version="$(git show HEAD:manifest.json | manifest_version)"
  [[ "$(git rev-parse -q --verify "refs/tags/v$version^{commit}")" == "$(git rev-parse HEAD)" ]] ||
    die "HEAD is not tagged v$version; run prepare first"
  echo "$version"
}

# Fails unless the file is an xpi of the version with a Mozilla signature.
check_signed() {
  local xpi="$1" version="$2" entries
  entries="$(unzip -Z1 "$xpi")" || die "$xpi is not a zip"
  grep -qE '^META-INF/(cose\.sig|mozilla\.rsa)$' <<<"$entries" || die "$xpi has no Mozilla signature"
  [[ "$(unzip -p "$xpi" manifest.json | manifest_version)" == "$version" ]] || die "$xpi is not version $version"
}

prepare() {
  local part="$1"
  [[ "$(git branch --show-current)" == main ]] || die "releases are cut from main"
  [[ -z "$(git status --porcelain)" ]] || die "working tree is not clean"

  local current major minor patch version tag
  current="$(manifest_version < manifest.json)"
  [[ "$current" =~ ^([0-9]+)\.([0-9]+)\.([0-9]+)$ ]] || die "manifest version '$current' is not like 1.2.0"
  major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}" patch="${BASH_REMATCH[3]}"
  case "$part" in
    major) version="$((major + 1)).0.0" ;;
    minor) version="$major.$((minor + 1)).0" ;;
    patch) version="$major.$minor.$((patch + 1))" ;;
    *) usage ;;
  esac
  tag="v$version"
  git rev-parse -q --verify "refs/tags/$tag" >/dev/null && die "tag $tag already exists"

  # Edits the line in place so the rest of the manifest keeps its formatting.
  sed -i.bak -E "s/(\"version\": *\")[^\"]+\"/\\1$version\"/" manifest.json && rm manifest.json.bak
  [[ "$(manifest_version < manifest.json)" == "$version" ]] || die "could not set the version in manifest.json"

  git commit -q -m "Release $tag" manifest.json
  git tag -a "$tag" -m "Release $tag"

  ./build.sh chrome "dist/tabscope-$version.zip"
  ./build.sh firefox "dist/tabscope-$version-unsigned.xpi"

  cat <<EOF

Prepared $tag (local only).
1. Run: $0 sign
2. Run: $0 publish

To discard: git tag -d $tag && git reset --hard HEAD~1
EOF
}

# Deletes only a directory that sign made with mktemp.
cleanup_sign() {
  [[ -n "${work:-}" && -d "$work" && "$(basename "$work")" == tabscope-sign.?????? ]] || return 0
  rm -rf -- "$work"
}

sign() {
  local version unsigned xpi
  version="$(tagged_version)"
  unsigned="dist/tabscope-$version-unsigned.xpi"
  xpi="dist/tabscope-$version.xpi"
  [[ -f "$unsigned" ]] || die "$unsigned is missing; run prepare first"
  [[ ! -f "$xpi" ]] || die "$xpi exists already; run: $0 publish"
  [[ -n "${WEB_EXT_API_KEY:-}" && -n "${WEB_EXT_API_SECRET:-}" ]] ||
    die "set WEB_EXT_API_KEY and WEB_EXT_API_SECRET to your addons.mozilla.org API key"
  command -v npx >/dev/null || die "npx is missing; install Node"

  work="$(mktemp -d "${TMPDIR:-/tmp}/tabscope-sign.XXXXXX")"
  trap cleanup_sign EXIT
  unzip -q "$unsigned" -d "$work/source"
  # web-ext reads the key from WEB_EXT_API_KEY and WEB_EXT_API_SECRET, so
  # it stays out of the process list.
  npx --yes web-ext@10 sign --no-config-discovery --no-input --channel unlisted \
    --source-dir "$work/source" --artifacts-dir "$work/signed"

  local signed=("$work"/signed/*.xpi)
  [[ ${#signed[@]} -eq 1 && -f "${signed[0]}" ]] || die "web-ext saved no signed xpi"
  check_signed "${signed[0]}" "$version"
  cp "${signed[0]}" "$xpi"
  echo "Signed $xpi. Next: $0 publish"
}

publish() {
  local version tag signed
  version="$(tagged_version)"
  tag="v$version"
  signed="${1:-dist/tabscope-$version.xpi}"
  [[ -f "$signed" ]] || die "no file at $signed; run: $0 sign"
  [[ -f "dist/tabscope-$version.zip" ]] || die "dist/tabscope-$version.zip is missing; run prepare first"
  gh auth status >/dev/null 2>&1 || die "gh is not logged in; run gh auth login"
  check_signed "$signed" "$version"

  local xpi="dist/tabscope-$version.xpi"
  [[ "$(cd "$(dirname "$signed")" && pwd)/$(basename "$signed")" == "$PWD/$xpi" ]] || cp "$signed" "$xpi"

  git push origin main "$tag"
  gh release create "$tag" "dist/tabscope-$version.zip" "$xpi" \
    --verify-tag --title "$tag" --generate-notes
}

case "${1:-}" in
  prepare) [[ $# -le 2 ]] || usage; prepare "${2:-patch}" ;;
  sign) [[ $# -eq 1 ]] || usage; sign ;;
  publish) [[ $# -le 2 ]] || usage; publish "${2:-}" ;;
  *) usage ;;
esac

#!/usr/bin/env bash
#
# Deploy the Planner web build to https://noobstr.me/planner/ over SSH.
#
# Usage:
#   scripts/deploy-noobstr.sh                  # build, back up, upload, verify
#   scripts/deploy-noobstr.sh --no-build       # upload the existing dist/
#   scripts/deploy-noobstr.sh --dry-run        # local checks only, no SSH
#   scripts/deploy-noobstr.sh --remote ~/noobstr.me/planner
#
# You will be prompted once for the SSH password for jbn_admin_noobstr unless
# your key is already authorized. Old hashed bundles are deliberately left in
# place so browsers holding a cached index.html keep working; only index.html,
# sw.js and any new assets are overwritten.
#
set -euo pipefail

HOST="${PLANNER_DEPLOY_HOST:-jbn_admin_noobstr@vps34151.dreamhostps.com}"
URL="${PLANNER_DEPLOY_URL:-https://noobstr.me/planner}"

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

DIST="dist"
DO_BUILD=1
DRY_RUN=0
REMOTE_DIR_ARG=""
PASSWORD_STDIN=0
FORCE_KEY=0

say()  { printf '==> %s\n' "$*"; }
warn() { printf 'WARNING: %s\n' "$*" >&2; }
die()  { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

usage() {
  cat <<'EOF'
Deploy the Planner web build to https://noobstr.me/planner/ over SSH.

Usage:
  scripts/deploy-noobstr.sh                  # build, back up, upload, verify
  scripts/deploy-noobstr.sh --no-build       # upload the existing dist/
  scripts/deploy-noobstr.sh --dry-run        # local checks only, no SSH
  scripts/deploy-noobstr.sh --remote ~/noobstr.me/planner

Options:
  --no-build        Skip `npm run build` and upload the existing dist/
  --dist DIR        Build output directory (default: dist)
  --remote PATH     Planner directory on the server (absolute or ~/...)
  --password-stdin  Read the SSH password from stdin instead of prompting
  --key             Do not prompt for a password; use your SSH key/agent
  --dry-run         Print what would be deployed, then exit
  -h, --help        Show this help

You are prompted once for the SSH password (input hidden), which is passed to
ssh via sshpass. Use --key if your key is authorized. Old hashed bundles are
left in place so clients with a cached index.html keep working.
EOF
  exit 0
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --no-build)       DO_BUILD=0 ;;
    --dry-run)        DRY_RUN=1 ;;
    --password-stdin) PASSWORD_STDIN=1 ;;
    --key)            FORCE_KEY=1 ;;
    --dist)           shift; DIST="${1:?--dist needs a directory}" ;;
    --remote)         shift; REMOTE_DIR_ARG="${1:?--remote needs a path}" ;;
    -h|--help)        usage ;;
    *) die "Unknown option: $1 (try --help)" ;;
  esac
  shift
done

if [[ -n "$REMOTE_DIR_ARG" && ! "$REMOTE_DIR_ARG" =~ ^[A-Za-z0-9_./~-]+$ ]]; then
  die "--remote contains unsupported characters (use letters, digits, . _ / ~ -)"
fi

[[ -d "$DIST" ]] || die "Build directory '$DIST' not found. Run without --no-build first."

# ---------------------------------------------------------------- build

if [[ $DO_BUILD -eq 1 ]]; then
  say "Building..."
  npm run build
fi

[[ -f "$DIST/index.html" ]] || die "$DIST/index.html not found"
[[ -f "$DIST/sw.js" ]]      || die "$DIST/sw.js not found"

BUNDLE_REL=$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' "$DIST/index.html" | head -n1)
[[ -n "$BUNDLE_REL" ]] || die "Could not find the JS bundle reference in $DIST/index.html"
[[ -f "$DIST/$BUNDLE_REL" ]] || die "Referenced bundle $DIST/$BUNDLE_REL is missing"

SW_VERSION=$(grep -o 'planner-[0-9][0-9.]*' "$DIST/sw.js" | head -n1 | sed 's/planner-//')
[[ -n "$SW_VERSION" ]] || die "Could not read the service worker version from $DIST/sw.js"

sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

LOCAL_INDEX_SHA=$(sha256 "$DIST/index.html")
LOCAL_BUNDLE_SHA=$(sha256 "$DIST/$BUNDLE_REL")

say "Local build: version $SW_VERSION, bundle $BUNDLE_REL"

if [[ $DRY_RUN -eq 1 ]]; then
  say "DRY RUN — no connection made"
  say "Would deploy $DIST/ ($BUNDLE_REL, sw planner-$SW_VERSION) to $HOST"
  say "index.html sha256 $LOCAL_INDEX_SHA"
  say "bundle     sha256 $LOCAL_BUNDLE_SHA"
  exit 0
fi

# ---------------------------------------------------------------- remote script
#
# Everything remote happens in ONE ssh session (one password prompt):
# locate the site, back it up, extract the tarball from stdin, chmod, report
# hashes. $target/$bundlerel are set by the two assignment lines prepended to
# the body, so the body itself stays literal and is evaluated on the server.

shq() { printf "'%s'" "$1"; }

BODY=$(cat <<'EOS'
set -e

if [ -z "$target" ]; then
  for d in "$HOME/noobstr.me/planner" "$HOME/public_html/planner" "$HOME/planner"; do
    if [ -f "$d/index.html" ]; then target="$d"; break; fi
  done
fi

if [ -z "$target" ]; then
  echo "__ERROR__ could not find the planner directory; re-run with --remote" >&2
  exit 11
fi

case "$target" in
  "~")   target="$HOME" ;;
  "~/"*) target="$HOME/${target#\~/}" ;;
esac

if [ ! -f "$target/index.html" ]; then
  echo "__ERROR__ no index.html in $target on the server" >&2
  exit 12
fi

oldbundle=$(grep -o 'assets/index-[A-Za-z0-9_-]*\.js' "$target/index.html" | head -n1 || true)
echo "__TARGET__ $target"
echo "__OLD_BUNDLE__ ${oldbundle:-unknown}"

stamp=$(date +%Y%m%d-%H%M%S)
mkdir -p "$HOME/planner-backups"
cp -a "$target" "$HOME/planner-backups/planner-$stamp"

tar -xzf - -C "$target"
find "$target" -type f -exec chmod 644 {} +
find "$target" -type d -exec chmod 755 {} +

echo "__BACKUP__ $HOME/planner-backups/planner-$stamp"
echo "__BUNDLE_SHA__ $(sha256sum "$target/$bundlerel" | cut -d' ' -f1)"
echo "__INDEX_SHA__ $(sha256sum "$target/index.html" | cut -d' ' -f1)"
EOS
)

REMOTE_CMD="target=$(shq "$REMOTE_DIR_ARG")
bundlerel=$(shq "$BUNDLE_REL")
$BODY"

# ---------------------------------------------------------------- auth

# Prompt ourselves so OpenSSH never falls back to a broken askpass helper
# (ksshaskpass on KDE can't parse ssh's prompt and just hangs).
SSH_BIN=(ssh)
SSH_EXTRA=()
if [[ $FORCE_KEY -eq 0 ]]; then
  if [[ $PASSWORD_STDIN -eq 1 ]]; then
    IFS= read -r SSHPASS || true
  elif (exec </dev/tty) 2>/dev/null; then
    printf 'SSH password for %s (blank = use key/agent): ' "$HOST" >/dev/tty
    IFS= read -r -s SSHPASS </dev/tty || true
    printf '\n' >/dev/tty
  else
    warn "No terminal available to prompt for a password; trying key auth only."
    warn "Use --password-stdin to pipe the password in."
  fi

  if [[ -n "${SSHPASS:-}" ]]; then
    command -v sshpass >/dev/null 2>&1 \
      || die "sshpass is required to use a password. Install it, or authorize your key and use --key."
    export SSHPASS
    SSH_BIN=(sshpass -e ssh)
  fi
fi

# With no password, disable interactive prompting so ssh fails immediately
# instead of hanging on an askpass helper.
if [[ "${SSH_BIN[0]}" == "ssh" ]]; then
  SSH_EXTRA=(-o BatchMode=yes)
fi

# ---------------------------------------------------------------- upload

say "Connecting to $HOST ..."
say "Uploading $DIST/ ..."

set +e
REMOTE_OUT=$(tar -C "$DIST" -czf - . | "${SSH_BIN[@]}" -T "${SSH_EXTRA[@]}" \
  -o ConnectTimeout=20 \
  -o ServerAliveInterval=30 \
  -o StrictHostKeyChecking=accept-new \
  "$HOST" "$REMOTE_CMD")
STATUS=$?
set -e

if [[ $STATUS -ne 0 ]]; then
  die "Remote deploy failed (ssh exit $STATUS). Check the error above; if it says 'Permission denied', the SSH password/key for $HOST is not valid."
fi

TARGET=$(sed -n 's/^__TARGET__ //p' <<<"$REMOTE_OUT")
BACKUP=$(sed -n 's/^__BACKUP__ //p' <<<"$REMOTE_OUT")
OLD_BUNDLE=$(sed -n 's/^__OLD_BUNDLE__ //p' <<<"$REMOTE_OUT")
REMOTE_BUNDLE_SHA=$(sed -n 's/^__BUNDLE_SHA__ //p' <<<"$REMOTE_OUT")
REMOTE_INDEX_SHA=$(sed -n 's/^__INDEX_SHA__ //p' <<<"$REMOTE_OUT")

[[ -n "$TARGET" ]] || die "Server did not report a target directory."
say "Remote target: $HOST:$TARGET"
say "Previous build: ${OLD_BUNDLE:-unknown}"

[[ "$REMOTE_BUNDLE_SHA" == "$LOCAL_BUNDLE_SHA" ]] \
  || die "Bundle checksum mismatch on server (local $LOCAL_BUNDLE_SHA, remote ${REMOTE_BUNDLE_SHA:-missing})."
[[ "$REMOTE_INDEX_SHA" == "$LOCAL_INDEX_SHA" ]] \
  || die "index.html checksum mismatch on server (local $LOCAL_INDEX_SHA, remote ${REMOTE_INDEX_SHA:-missing})."
say "Server files match the local build."

# ---------------------------------------------------------------- verify over HTTPS

# Any unknown path on noobstr.me returns a 200 soft-404 page, so compare
# content hashes rather than HTTP status codes.
say "Verifying $URL/ ..."
TMP_DIR=$(mktemp -d "${TMPDIR:-/tmp}/planner-verify.XXXXXX")
trap 'rm -rf "$TMP_DIR"' EXIT

CB="cb$(date +%s)"
curl -fsS --max-time 30 "$URL/?$CB" -o "$TMP_DIR/live-index.html" \
  || die "Could not fetch $URL/"

if ! grep -q "$BUNDLE_REL" "$TMP_DIR/live-index.html"; then
  warn "Live index.html does not reference $BUNDLE_REL."
  warn "The server may still be serving a cached copy; retry in a minute."
  exit 1
fi

curl -fsS --max-time 180 "$URL/$BUNDLE_REL?$CB" -o "$TMP_DIR/live-bundle.js" \
  || die "Could not fetch $URL/$BUNDLE_REL"
LIVE_BUNDLE_SHA=$(sha256 "$TMP_DIR/live-bundle.js")
[[ "$LIVE_BUNDLE_SHA" == "$LOCAL_BUNDLE_SHA" ]] \
  || die "Live bundle checksum mismatch (local $LOCAL_BUNDLE_SHA, live $LIVE_BUNDLE_SHA)."

curl -fsS --max-time 30 "$URL/sw.js?$CB" -o "$TMP_DIR/live-sw.js" \
  || die "Could not fetch $URL/sw.js"
grep -q "planner-$SW_VERSION" "$TMP_DIR/live-sw.js" \
  || die "Live sw.js does not report version planner-$SW_VERSION."

say "Live site verified: $BUNDLE_REL, sw planner-$SW_VERSION, sha256 ${LIVE_BUNDLE_SHA:0:12}..."
say "Backup kept at $HOST:$BACKUP"
say "Done: $URL/"

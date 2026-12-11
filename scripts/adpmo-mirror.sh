#!/usr/bin/env bash
#
# Mirror the public ADPMO community calendar into the Planner deployment so
# the Planner web app can subscribe same-origin (no CORS, no GoDaddy WAF).
#
# Install as a cron job on the Planner host:
#   */10 * * * * /home/jbn_admin_noobstr/bin/adpmo-mirror.sh >> /home/jbn_admin_noobstr/logs/adpmo-mirror.log 2>&1
#
# The write is atomic: a failed or WAF-challenged fetch leaves the previous
# good file in place, so the feed can never be replaced by the "One moment,
# please..." HTML page.
#
set -euo pipefail

FEED_URL="${ADPMO_FEED_URL:-https://adpmo.com/?adpmo_ics=1}"
OUT="${1:-$HOME/noobstr.me/planner/aurora.ics}"

mkdir -p "$(dirname "$OUT")"
tmp="$(mktemp "${OUT}.tmp.XXXXXX")"
trap 'rm -f "$tmp"' EXIT

curl -fsS --max-time 30 --retry 2 --retry-delay 5 \
  -A 'PlannerFeedMirror/1.0 (+https://noobstr.me/planner/)' \
  "$FEED_URL" -o "$tmp"

# Reject the WAF challenge page or any other non-calendar response.
if ! grep -q 'BEGIN:VCALENDAR' "$tmp"; then
  echo "$(date -u +%FT%TZ) mirror: response is not an iCalendar feed" >&2
  exit 1
fi
if ! grep -q 'BEGIN:VEVENT' "$tmp"; then
  echo "$(date -u +%FT%TZ) mirror: feed has no VEVENTs" >&2
  exit 1
fi

chmod 644 "$tmp"
mv -f "$tmp" "$OUT"
trap - EXIT
echo "$(date -u +%FT%TZ) mirror: updated $OUT ($(wc -c < "$OUT") bytes)"

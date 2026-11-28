#!/usr/bin/env bash
# Post-deploy warm-up (audit follow-up, 28 Nov 2026): the first pages after a deploy were slow because each page and
# API route module loads on its first request and the database pool starts empty. This asks for the main pages and
# reads once, a few at a time, without signing in (they answer with a redirect or 401 after loading their module),
# and checks readiness several times at once so the pool opens connections. Best effort: it never fails a deploy.
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
paths=(/ /operations /pos /reports /pay /workforce /schedule /settings /transfers /vendors /notifications
  /api/v1/landing?location=all /api/v1/me/owner-confirmations /api/v1/me/notifications/unread /api/v1/me/pay-periods
  /api/v1/me/schedule /api/v1/landing/sales?location=all /api/v1/accountant/download /api/ready /api/ready /api/ready /api/ready)
started=$(date +%s%N)
printf '%s\n' "${paths[@]}" | xargs -P 6 -I{} bash -c '"$0" "$1" >/dev/null 2>&1 || true' "$SCRIPT_DIR/profile-curl.sh" {} || true
echo "Warm-up asked for ${#paths[@]} pages and reads in $(( ($(date +%s%N) - started) / 1000000 )) ms."

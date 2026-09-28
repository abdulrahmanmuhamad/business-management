#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
for attempt in $(seq 1 30); do
  web="$(compose ps --format json web 2>/dev/null || true)"
  worker="$(compose ps --format json worker 2>/dev/null || true)"
  postgres="$(compose ps --format json postgres 2>/dev/null || true)"
  if grep -q 'healthy' <<<"$web" && grep -q 'healthy' <<<"$worker" && grep -q 'healthy' <<<"$postgres"; then break; fi
  test "$attempt" -lt 30 || { echo "Container health did not converge." >&2; exit 1; }
  sleep 2
done
"$SCRIPT_DIR/profile-curl.sh" /api/health >/dev/null
"$SCRIPT_DIR/profile-curl.sh" /api/ready >/dev/null
compose run --rm --no-deps migration-status >/dev/null
echo "HTTPS, web, worker, PostgreSQL and migration health passed."

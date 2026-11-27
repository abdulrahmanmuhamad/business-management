#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
for attempt in $(seq 1 30); do
  # Exact State/Health per service (a plain text match for "healthy" also matched "unhealthy").
  if compose ps --all --format json web worker postgres 2>/dev/null | node "$STAGING_DIR/ops/container-health.mjs" web worker postgres 2>/dev/null; then break; fi
  test "$attempt" -lt 30 || { echo "Container health did not converge." >&2; exit 1; }
  sleep 2
done
"$SCRIPT_DIR/profile-curl.sh" /api/health >/dev/null
"$SCRIPT_DIR/profile-curl.sh" /api/ready >/dev/null
compose run --rm --no-deps migration-status >/dev/null
echo "HTTPS, web, worker, PostgreSQL and migration health passed."

#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
test -n "${BM_OFFHOST_RECEIPT_ROOT:-}" && test -d "$BM_OFFHOST_RECEIPT_ROOT" || { echo "Explicit independently sourced off-host receipt directory is required." >&2; exit 1; }
docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$DEPLOYMENT_FILE" --env-file "$RELEASE_FILE" \
  --file "$COMPOSE_FILE" --file "$STAGING_DIR/monitor.compose.yaml" run --rm --no-deps operational-monitor

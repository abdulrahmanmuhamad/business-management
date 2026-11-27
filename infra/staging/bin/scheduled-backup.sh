#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
lifecycle_lock
"$SCRIPT_DIR/backup.sh"
node "$STAGING_DIR/ops/retention-apply.mjs" "$(env_value "$DEPLOYMENT_FILE" BM_BACKUP_HOST_PATH)"

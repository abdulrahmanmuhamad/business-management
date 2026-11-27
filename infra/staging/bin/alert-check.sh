#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
if ! "$SCRIPT_DIR/health-check.sh" >/dev/null; then systemd-cat -t laila26-staging-alert echo "staging health validation failed"; exit 1; fi
backup_root="$(env_value "$DEPLOYMENT_FILE" BM_BACKUP_HOST_PATH)"
# Only a complete set that passed verification counts, aged by its own name (not the folder's modified time).
if ! node "$STAGING_DIR/ops/backup-receipt.mjs" fresh "$backup_root" "$BACKUP_RECEIPTS" 129600; then
  systemd-cat -t laila26-staging-alert echo "no verified encrypted backup in the last 36 hours"; exit 1
fi
echo "Health and encrypted-backup freshness are within policy."

#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
if ! "$SCRIPT_DIR/health-check.sh" >/dev/null; then systemd-cat -t laila26-staging-alert echo "staging health validation failed"; exit 1; fi
backup_root="$(env_value "$DEPLOYMENT_FILE" BM_BACKUP_HOST_PATH)"
latest="$(find "$backup_root" -mindepth 1 -maxdepth 1 -type d -name '????????T??????Z-????????????' -printf '%T@\n' | sort -n | tail -1)"
test -n "$latest" || { systemd-cat -t laila26-staging-alert echo "no encrypted backup set exists"; exit 1; }
now="$(date +%s)"; age="${latest%.*}"; test "$((now-age))" -le 129600 || { systemd-cat -t laila26-staging-alert echo "latest encrypted backup is older than 36 hours"; exit 1; }
echo "Health and encrypted-backup freshness are within policy."

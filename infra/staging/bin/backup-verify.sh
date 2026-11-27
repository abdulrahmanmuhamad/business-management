#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_recovery_files
backup_set="${1:-}"
[[ "$backup_set" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "Supply an exact backup set name." >&2; exit 1; }
export BACKUP_SET="$backup_set"
compose --profile operations run --rm -T --entrypoint /bin/bash backup-verify -s -- < "$STAGING_DIR/ops/verify-backup.sh"
record_backup_verified "$backup_set"

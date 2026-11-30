#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
lifecycle_lock
case "${1:-}" in
  "") require_files ;;
  --historical-release) require_recovery_files ;;
  *) echo "Unsupported backup release-validation mode." >&2; exit 1 ;;
esac
writers='^(web|worker|caddy|migrate|provision-roles|bootstrap-tool)$'
# Post-#240 audit CP17: the writer list must come from a successful inspection. A failed `compose ps` used to read as
# "no writers running", so nothing was stopped and the capture was still marked quiesced.
running_services() {
  local listed
  listed="$(compose ps --status running --services)" || { echo "Could not inspect which services are running; backup stopped before capture." >&2; return 1; }
  printf '%s\n' "$listed" | grep -E "$writers" || true
}
running="$(running_services)"
restored=false
restore_state() {
  test "$restored" = false || return 0
  restored=true
  if test -n "$running"; then compose start $running >/dev/null; fi
}
on_exit() { status=$?; if test "$status" -ne 0 || test "${KEEP_WRITERS_QUIESCED:-false}" != true; then restore_state; fi; exit "$status"; }
trap on_exit EXIT
if test -n "$running"; then compose stop --timeout 30 $running >/dev/null; fi
still_running="$(running_services)"
test -z "$still_running" || { echo "A mutation-capable service remains active." >&2; exit 1; }
export BACKUP_BOUNDARY_STARTED_AT="$(date -u +%Y-%m-%dT%H:%M:%SZ)" BACKUP_WRITERS_QUIESCED=true
output="$(compose --profile operations run --rm backup)"; printf '%s\n' "$output"
backup_set="$(printf '%s\n' "$output" | sed -n 's/^Encrypted coordinated backup set created: //p')"
[[ "$backup_set" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "Backup did not return a safe set identity." >&2; exit 1; }
BACKUP_SET="$backup_set" compose --profile operations run --rm -T --entrypoint /bin/bash backup-verify -s -- < "$STAGING_DIR/ops/verify-backup.sh"
record_backup_verified "$backup_set"
echo "Coordinated backup and offline authentication verification passed: $backup_set"

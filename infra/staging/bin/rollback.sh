#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
lifecycle_lock
require_files
current="$RELEASE_STORE/current.env"; previous="$RELEASE_STORE/previous.env"; pending="$RELEASE_STORE/pending.env"
test -f "$current" && test -f "$previous" && test ! -e "$pending" || { echo "Rollback bookkeeping is incomplete or busy." >&2; exit 1; }
validate_release_images "$current"; validate_release_images "$previous"
target_head="$(env_value "$previous" BM_MIGRATION_HEAD)"
test "$target_head" = "$(env_value "$current" BM_MIGRATION_HEAD)" || { echo "Rollback is incompatible with the current migration head; forward fix required." >&2; exit 1; }
compose_with_release "$previous" run --rm --no-deps migration-status >/dev/null
install -m 0600 -- "$previous" "$pending"
completed=false
on_exit() { status=$?; if test "$completed" != true; then rm -f -- "$pending"; compose_with_release "$current" up --no-deps --detach --wait --wait-timeout 180 web worker caddy || status=1; fi; exit "$status"; }
trap on_exit EXIT INT TERM
compose_with_release "$pending" up --no-deps --detach --wait --wait-timeout 180 web worker caddy
BM_RELEASE_FILE="$pending" "$SCRIPT_DIR/health-check.sh"
BM_RELEASE_FILE="$pending" "$SCRIPT_DIR/smoke-test.sh"
install -m 0600 -- "$current" "$previous.next"; mv -- "$pending" "$current"; mv -- "$previous.next" "$previous"
completed=true
echo "Complete immutable application/Caddy release rolled back; database migrations were not reversed."

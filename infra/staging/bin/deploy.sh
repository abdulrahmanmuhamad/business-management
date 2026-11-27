#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
lifecycle_lock
"$SCRIPT_DIR/preflight.sh"
install -d -m 0700 -- "$RELEASE_STORE"
pending="$RELEASE_STORE/pending.env"; current="$RELEASE_STORE/current.env"; previous="$RELEASE_STORE/previous.env"
test ! -e "$pending" || { echo "A pending deployment already exists; operator reconciliation is required." >&2; exit 1; }
install -m 0600 -- "$RELEASE_FILE" "$pending"
former=""; if test -f "$current"; then former="$current"; fi
completed=false
migrations_started=false
restore_former() {
  if test -n "$former" && test "$migrations_started" = true &&
     test "$(env_value "$former" BM_MIGRATION_HEAD)" != "$(env_value "$pending" BM_MIGRATION_HEAD)"; then
    # The database may already be on the new migrations, which the former image was never tested against.
    # Restarting it could serve wrong results, so stop the app and leave a forward fix to the operator.
    compose_with_release "$pending" stop web worker caddy || true
    echo "Deploy failed after migrations may have run; the former release is NOT restarted because its migration head differs." >&2
    echo "The app is stopped. Forward fix: deploy a corrected release, or restore the pre-deploy backup (see docs/runbooks/staging-deployment.md)." >&2
    rm -f -- "$pending"
    return 1
  fi
  rm -f -- "$pending"
  if test -n "$former"; then
    validate_recovery_release_images "$former"
    compose_with_release "$former" up --no-deps --detach --wait --wait-timeout 180 web worker caddy
  else
    compose down --remove-orphans
  fi
}
on_exit() { status=$?; if test "$completed" != true; then restore_former || status=1; fi; exit "$status"; }
trap on_exit EXIT INT TERM
validate_release_images "$pending"
compose_with_release "$pending" up --detach --wait --wait-timeout 180 postgres
database="$(env_value "$SECRETS_FILE" POSTGRES_DATABASE)"
populated="$(compose_with_release "$pending" exec -T postgres psql --username postgres --dbname "$database" --tuples-only --no-align --command="SELECT CASE WHEN EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE c.relkind='r' AND n.nspname NOT IN ('pg_catalog','information_schema')) THEN 'yes' ELSE 'no' END")"
if test "$populated" = yes; then
  echo "Persistent database state is populated; a verified coordinated backup is mandatory."
  backup_release="$pending"; backup_mode=()
  if test -n "$former"; then backup_release="$former"; backup_mode=(--historical-release); fi
  KEEP_WRITERS_QUIESCED=true BM_RELEASE_FILE="$backup_release" "$SCRIPT_DIR/backup.sh" "${backup_mode[@]}"
else
  echo "Persistent database state is empty; no nonexistent-data backup is required."
fi
test "${BM_DEPLOY_FAIL_STAGE:-}" != start || { echo "Injected start failure." >&2; exit 1; }
migrations_started=true
compose_with_release "$pending" up --detach --wait --wait-timeout 180 postgres provision-roles migrate web worker caddy
test "${BM_DEPLOY_FAIL_STAGE:-}" != health || { echo "Injected health failure." >&2; exit 1; }
BM_RELEASE_FILE="$pending" "$SCRIPT_DIR/health-check.sh"
test "${BM_DEPLOY_FAIL_STAGE:-}" != smoke || { echo "Injected smoke failure." >&2; exit 1; }
BM_RELEASE_FILE="$pending" "$SCRIPT_DIR/smoke-test.sh"
if test -n "$former"; then install -m 0600 -- "$former" "$previous.tmp"; mv -- "$previous.tmp" "$previous"; fi
mv -- "$pending" "$current"
completed=true
echo "Transactional staging deployment completed; current was promoted only after health and smoke."

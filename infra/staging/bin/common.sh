#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
STAGING_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd -- "$STAGING_DIR/../.." && pwd -P)"
COMPOSE_FILE="$STAGING_DIR/compose.yaml"
SECRETS_FILE="${BM_STAGING_SECRETS_FILE:-/opt/laila26/secrets/staging.env}"
DEPLOYMENT_FILE="${BM_STAGING_DEPLOYMENT_FILE:-/opt/laila26/config/staging.deployment.env}"
RELEASE_FILE="${BM_RELEASE_FILE:-$STAGING_DIR/.release.env}"
RELEASE_STORE="${BM_RELEASE_STORE:-/opt/laila26/releases}"
[[ "$REPO_ROOT" != "/" && -f "$REPO_ROOT/package.json" && -f "$COMPOSE_FILE" ]] || { echo "Unsafe repository path." >&2; exit 1; }
env_value() { node "$STAGING_DIR/ops/read-env-value.mjs" "$1" "$2"; }
PROJECT="${COMPOSE_PROJECT_NAME:-}"
if test -z "$PROJECT" && test -f "$RELEASE_FILE"; then PROJECT="$(env_value "$RELEASE_FILE" COMPOSE_PROJECT_NAME)"; fi
if test -z "$PROJECT" && test -f "$DEPLOYMENT_FILE"; then PROJECT="$(env_value "$DEPLOYMENT_FILE" COMPOSE_PROJECT_NAME)"; fi
compose() {
  test -n "$PROJECT" || { echo "COMPOSE_PROJECT_NAME is required." >&2; return 1; }
  docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$DEPLOYMENT_FILE" --env-file "$RELEASE_FILE" --file "$COMPOSE_FILE" "$@"
}
require_files() {
  test -f "$SECRETS_FILE" || { echo "Missing root-readable staging secret file." >&2; exit 1; }
  test -f "$DEPLOYMENT_FILE" || { echo "Missing deployment profile file." >&2; exit 1; }
  test -f "$RELEASE_FILE" || { echo "Missing exact release identity file." >&2; exit 1; }
  node "$STAGING_DIR/ops/validate-release-record.mjs" "$RELEASE_FILE" >/dev/null
}
require_recovery_files() {
  test -f "$SECRETS_FILE" || { echo "Missing root-readable staging secret file." >&2; exit 1; }
  test -f "$DEPLOYMENT_FILE" || { echo "Missing deployment profile file." >&2; exit 1; }
  test -f "$RELEASE_FILE" || { echo "Missing exact release identity file." >&2; exit 1; }
  node "$STAGING_DIR/ops/validate-release-record.mjs" "$RELEASE_FILE" --recovery >/dev/null
}
compose_with_release() {
  local release="$1" release_project; shift
  release_project="$(env_value "$release" COMPOSE_PROJECT_NAME)"
  docker compose --project-name "$release_project" --env-file "$SECRETS_FILE" --env-file "$DEPLOYMENT_FILE" --env-file "$release" --file "$COMPOSE_FILE" "$@"
}
validate_release_images() {
  validate_release_images_for_mode "$1"
}
validate_recovery_release_images() {
  validate_release_images_for_mode "$1" --recovery
}
validate_release_images_for_mode() {
  local release="$1" validation_mode="${2:-}" sha image digest actual_source actual_revision
  if test -n "$validation_mode"; then
    node "$STAGING_DIR/ops/validate-release-record.mjs" "$release" "$validation_mode" >/dev/null
  else
    node "$STAGING_DIR/ops/validate-release-record.mjs" "$release" >/dev/null
  fi
  sha="$(env_value "$release" BM_RELEASE_SHA)"
  test "$(sha256sum "$(env_value "$release" BM_CADDYFILE)" | cut -d' ' -f1)" = "$(env_value "$release" BM_CADDYFILE_SHA256)" || { echo "Caddy configuration identity mismatch." >&2; return 1; }
  for kind in WEB WORKER OPS; do
    image="$(env_value "$release" "BM_${kind}_IMAGE")"; digest="$(env_value "$release" "BM_${kind}_DIGEST")"
    [[ "$image" == *"@$digest" ]] || return 1
    actual_source="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "$image")"
    actual_revision="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")"
    test "$actual_source" = "https://github.com/abdulrahmanmuhamad/business-management" && test "$actual_revision" = "$sha" || { echo "Application image provenance mismatch." >&2; return 1; }
  done
  image="$(env_value "$release" BM_CADDY_IMAGE)"; digest="$(env_value "$release" BM_CADDY_DIGEST)"
  [[ "$image" == *"@$digest" ]] && docker image inspect "$image" >/dev/null
}
bootstrap_metadata_valid() {
  local file="$1"
  test "$(stat -c '%a' "$file")" = 600 &&
    test "$(stat -c '%u' "$file")" = "${BM_BOOTSTRAP_EXPECTED_UID:-0}" &&
    test "$(stat -c '%g' "$file")" = "${BM_BOOTSTRAP_EXPECTED_GID:-0}"
}
validate_bootstrap_file() {
  local file="$1" expected="/opt/laila26/secrets/bootstrap-once.env"
  test "$file" = "$expected" && test -f "$file" && test ! -L "$file" || { echo "Bootstrap file must be the expected regular non-symlink file." >&2; return 1; }
  test "$(realpath -- "$file")" = "$expected" || { echo "Bootstrap file escaped its bounded location." >&2; return 1; }
  bootstrap_metadata_valid "$file" || { echo "Bootstrap file owner, group or mode is invalid." >&2; return 1; }
  node "$STAGING_DIR/ops/validate-bootstrap-env-file.mjs" "$file" >/dev/null
}
# Audit OPS-02: deploy, rollback, migrate and backups share one host lock, so a scheduled backup can never stop or
# restart the app in the middle of a deploy (or the other way round). A script started by one that already holds the
# lock (deploy -> backup) reuses it instead of waiting on itself.
LIFECYCLE_LOCK="${BM_LIFECYCLE_LOCK:-/run/lock/laila26-lifecycle.lock}"
lifecycle_lock() {
  test "${BM_LIFECYCLE_LOCK_HELD:-}" = "$LIFECYCLE_LOCK" && return 0
  exec 9>>"$LIFECYCLE_LOCK"
  flock --wait "${BM_LIFECYCLE_LOCK_WAIT:-1800}" 9 || { echo "Another deploy or backup is still running on this host." >&2; exit 1; }
  export BM_LIFECYCLE_LOCK_HELD="$LIFECYCLE_LOCK"
}
# Audit OPS-03: a backup counts as fresh only once it was verified; the receipt ties the set name to its manifest.
BACKUP_RECEIPTS="${BM_BACKUP_RECEIPTS:-/opt/laila26/backup-verified}"
record_backup_verified() {
  node "$STAGING_DIR/ops/backup-receipt.mjs" write "$(env_value "$DEPLOYMENT_FILE" BM_BACKUP_HOST_PATH)" "$BACKUP_RECEIPTS" "$1" ||
    echo "Warning: backup $1 verified but its receipt could not be written; the freshness alert will not count it." >&2
}

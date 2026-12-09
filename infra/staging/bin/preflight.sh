#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
test "$(stat -c '%a' "$SECRETS_FILE")" = "600" || { echo "Secrets file must have mode 0600." >&2; exit 1; }
expected_owner=root
[[ "$(env_value "$DEPLOYMENT_FILE" STAGING_HOST)" == *.test ]] && expected_owner="$(id -un)"
test "$(stat -c '%U' "$SECRETS_FILE")" = "$expected_owner" || { echo "Secrets file owner is invalid for this profile." >&2; exit 1; }
docker_version="$(docker version --format '{{.Server.Version}}')"
compose_version="$(docker compose version --short)"
test "$docker_version" = "29.8.1" || { echo "Docker Server 29.8.1 is required." >&2; exit 1; }
test "$compose_version" = "5.5.1" || { echo "Docker Compose 5.5.1 is required." >&2; exit 1; }
node "$STAGING_DIR/validate-deployment-profile.mjs" "$DEPLOYMENT_FILE"
node "$STAGING_DIR/validate-deployment-env.mjs" "$SECRETS_FILE" "$DEPLOYMENT_FILE"
node "$STAGING_DIR/ops/validate-release-record.mjs" "$RELEASE_FILE" --verify-caddyfile
for name in COMPOSE_PROJECT_NAME STAGING_HOST BM_HTTP_BIND BM_HTTP_PORT BM_HTTPS_BIND BM_HTTPS_PORT BETTER_AUTH_URL BM_EVIDENCE_HOST_PATH BM_BACKUP_HOST_PATH BM_RESTORE_HOST_PATH BACKUP_AGE_IDENTITY_HOST_PATH BM_MAIL_EGRESS_NETWORK; do
  test "$(env_value "$RELEASE_FILE" "$name")" = "$(env_value "$DEPLOYMENT_FILE" "$name")" || { echo "Release record and selected deployment profile disagree." >&2; exit 1; }
done
mail_egress_network="$(env_value "$RELEASE_FILE" BM_MAIL_EGRESS_NETWORK)"
docker network inspect "$mail_egress_network" >/dev/null 2>&1 || {
  echo "Required manually managed mail-egress network is absent: $mail_egress_network" >&2
  exit 1
}
release_sha="$(env_value "$RELEASE_FILE" BM_RELEASE_SHA)"; migration_head="$(env_value "$RELEASE_FILE" BM_MIGRATION_HEAD)"
if git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  test "$(git -C "$REPO_ROOT" rev-parse HEAD)" = "$release_sha" || { echo "Checkout does not match release SHA." >&2; exit 1; }
else
  archive="${BM_SOURCE_ARCHIVE:-}"; expected_archive_sha="${BM_SOURCE_ARCHIVE_SHA256:-}"; source_commit="${BM_SOURCE_COMMIT:-}"
  test -f "$archive" && [[ "$expected_archive_sha" =~ ^[0-9a-f]{64}$ ]] && test "$source_commit" = "$release_sha" || { echo "Archive-mode preflight requires the exact release identity." >&2; exit 1; }
  test "$(sha256sum "$archive" | cut -d' ' -f1)" = "$expected_archive_sha" || { echo "Source archive checksum mismatch." >&2; exit 1; }
  archive_verify="$(mktemp -d)"
  cleanup_archive() { rm -rf -- "$archive_verify"; }
  trap cleanup_archive EXIT INT TERM
  tar --extract --gzip --file "$archive" --directory "$archive_verify" --no-same-owner --no-same-permissions
  diff --recursive --brief --no-dereference --exclude=node_modules --exclude=.next --exclude=dist --exclude=.local --exclude=coverage --exclude=playwright-report --exclude=test-results "$archive_verify" "$REPO_ROOT" >/dev/null || { echo "Working tree does not match the authenticated source archive." >&2; exit 1; }
fi
actual_head="$(find "$REPO_ROOT/packages/database/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' -printf '%f\n' | sort | tail -n 1)"
test "$actual_head" = "$migration_head" || { echo "Checkout migration head does not match release metadata." >&2; exit 1; }
for directory in "$(env_value "$RELEASE_FILE" BM_EVIDENCE_HOST_PATH)" "$(env_value "$RELEASE_FILE" BM_BACKUP_HOST_PATH)" "$(env_value "$RELEASE_FILE" BM_RESTORE_HOST_PATH)"; do
  test -d "$directory" && test -w "$directory" || { echo "Required private directory is absent or not writable: $directory" >&2; exit 1; }
done
identity="$(env_value "$RELEASE_FILE" BACKUP_AGE_IDENTITY_HOST_PATH)"
test -f "$identity" && test ! -L "$identity" \
  && test "$(stat -c '%a' "$identity")" = 640 \
  && test "$(stat -c '%U' "$identity")" = "$expected_owner" \
  && test "$(stat -c '%g' "$identity")" = 10001 \
  || { echo "Backup age identity owner/group/type/mode is invalid." >&2; exit 1; }
free_kb="$(df -Pk "$(env_value "$RELEASE_FILE" BM_BACKUP_HOST_PATH)" | awk 'NR==2 {print $4}')"
test "$free_kb" -ge 20971520 || { echo "At least 20 GiB free disk is required." >&2; exit 1; }
compose config --quiet
validate_release_images "$RELEASE_FILE"
if [[ "$(compose ps --status running --services postgres)" = "postgres" ]]; then
  initialized="$(compose exec -T postgres psql --username=postgres --dbname="$(env_value "$SECRETS_FILE" POSTGRES_DATABASE)" --no-password --tuples-only --no-align --set=ON_ERROR_STOP=1 --command="SELECT EXISTS(SELECT 1 FROM pg_namespace WHERE nspname='bm')")"
  case "$initialized" in
    t) compose --profile operations run --rm --no-deps runtime-role-audit >/dev/null ;;
    f) echo "Empty database: role safety will be checked transactionally during provisioning and again after migrations." ;;
    *) echo "Unable to establish database initialization state." >&2; exit 1 ;;
  esac
else
  echo "Database role audit deferred to initial provisioning and finalized migration grants."
fi
echo "Staging preflight passed for exact release $release_sha."

#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
test "$(stat -c '%a' "$SECRETS_FILE")" = "600" || { echo "Secrets file must have mode 0600." >&2; exit 1; }
test "$(stat -c '%U' "$SECRETS_FILE")" = "root" || { echo "Secrets file must be owned by root." >&2; exit 1; }
docker_version="$(docker version --format '{{.Server.Version}}')"
compose_version="$(docker compose version --short)"
test "$docker_version" = "29.8.1" || { echo "Docker Server 29.8.1 is required." >&2; exit 1; }
test "$compose_version" = "5.5.1" || { echo "Docker Compose 5.5.1 is required." >&2; exit 1; }
node "$STAGING_DIR/validate-deployment-env.mjs" "$SECRETS_FILE"
set -a; source "$RELEASE_FILE"; set +a
[[ "${BM_RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "Release SHA is invalid." >&2; exit 1; }
[[ "${BM_MIGRATION_HEAD:-}" =~ ^[0-9]{3}_[a-z0-9_]+\.sql$ ]] || { echo "Release migration head is invalid." >&2; exit 1; }
test "$(git -C "$REPO_ROOT" rev-parse HEAD)" = "$BM_RELEASE_SHA" || { echo "Checkout does not match release SHA." >&2; exit 1; }
actual_head="$(find "$REPO_ROOT/packages/database/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' -printf '%f\n' | sort | tail -n 1)"
test "$actual_head" = "$BM_MIGRATION_HEAD" || { echo "Checkout migration head does not match release metadata." >&2; exit 1; }
for directory in "${BM_EVIDENCE_HOST_PATH:-/opt/laila26/data/private-evidence}" "${BM_BACKUP_HOST_PATH:-/opt/laila26/backups}"; do
  test -d "$directory" && test -w "$directory" || { echo "Required private directory is absent or not writable: $directory" >&2; exit 1; }
done
free_kb="$(df -Pk "${BM_BACKUP_HOST_PATH:-/opt/laila26/backups}" | awk 'NR==2 {print $4}')"
test "$free_kb" -ge 20971520 || { echo "At least 20 GiB free disk is required." >&2; exit 1; }
compose config --quiet
echo "Staging preflight passed for exact release $BM_RELEASE_SHA."

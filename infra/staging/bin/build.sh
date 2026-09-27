#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
sha="$(git -C "$REPO_ROOT" rev-parse HEAD)"
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
migration_head="$(find "$REPO_ROOT/packages/database/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' -printf '%f\n' | sort | tail -n 1)"
[[ "$migration_head" =~ ^[0-9]{3}_[a-z0-9_]+\.sql$ ]] || { echo "Migration head is invalid." >&2; exit 1; }
test -z "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" || { echo "Tracked checkout must be clean before an image build." >&2; exit 1; }
docker build --pull=false --build-arg "VCS_REF=$sha" --tag "laila26-web:$sha" --file "$REPO_ROOT/infra/docker/web.Dockerfile" "$REPO_ROOT"
docker build --pull=false --build-arg "VCS_REF=$sha" --tag "laila26-worker:$sha" --file "$REPO_ROOT/infra/docker/worker.Dockerfile" "$REPO_ROOT"
docker build --pull=false --build-arg "VCS_REF=$sha" --tag "laila26-ops:$sha" --file "$REPO_ROOT/infra/docker/ops.Dockerfile" "$REPO_ROOT"
for image in web worker ops; do
  test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "laila26-$image:$sha")" = "$sha"
done
release_tmp="$RELEASE_FILE.tmp"
printf 'BM_RELEASE_SHA=%s\nBM_MIGRATION_HEAD=%s\nBM_WEB_IMAGE=laila26-web:%s\nBM_WORKER_IMAGE=laila26-worker:%s\nBM_OPS_IMAGE=laila26-ops:%s\nBM_EVIDENCE_HOST_PATH=/opt/laila26/data/private-evidence\nBM_BACKUP_HOST_PATH=/opt/laila26/backups\n' "$sha" "$migration_head" "$sha" "$sha" "$sha" >"$release_tmp"
mv -- "$release_tmp" "$RELEASE_FILE"
echo "Built and labeled staging images for $sha."

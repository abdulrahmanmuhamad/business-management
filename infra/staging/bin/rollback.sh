#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
previous="/opt/laila26/releases/previous.env"
test -f "$previous" || { echo "No bounded previous release exists." >&2; exit 1; }
set -a; source "$previous"; set +a
[[ "${BM_RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "Previous release identity is invalid." >&2; exit 1; }
[[ "${BM_MIGRATION_HEAD:-}" =~ ^[0-9]{3}_[a-z0-9_]+\.sql$ ]] || { echo "Previous migration head is invalid." >&2; exit 1; }
for pair in "web:$BM_WEB_IMAGE" "worker:$BM_WORKER_IMAGE" "ops:$BM_OPS_IMAGE"; do
  image="${pair#*:}"
  test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$BM_RELEASE_SHA" || { echo "Rollback image identity mismatch." >&2; exit 1; }
done
rollback_env="$STAGING_DIR/.rollback.env"
cp -- "$previous" "$rollback_env"
node "$STAGING_DIR/validate-deployment-env.mjs" "$SECRETS_FILE"
current_head="$(compose exec -T postgres psql --username postgres --dbname laila26_staging --tuples-only --no-align --command='SELECT max(name) FROM bm_migrations.applied')"
test "$current_head" = "$BM_MIGRATION_HEAD" || { echo "Previous application is not declared compatible with the current migration head; forward-fix required." >&2; rm -f -- "$rollback_env"; exit 1; }
docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$rollback_env" --file "$COMPOSE_FILE" config --quiet
docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$rollback_env" --file "$COMPOSE_FILE" up --detach --wait --wait-timeout 180 web worker caddy
cp -- "$previous" /opt/laila26/releases/current.env
rm -f -- "$rollback_env"
echo "Application images rolled back to $BM_RELEASE_SHA; database migrations were not reversed."

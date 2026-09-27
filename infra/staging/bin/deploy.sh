#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
"$SCRIPT_DIR/preflight.sh"
release_store="/opt/laila26/releases"
install -d -m 0700 -- "$release_store"
if compose ps --status running --quiet postgres | grep -q .; then
  echo "Existing database detected; creating the required encrypted pre-migration backup."
  backup_release="$RELEASE_FILE"
  if test -f "$release_store/current.env"; then backup_release="$release_store/current.env"; fi
  docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$backup_release" --file "$COMPOSE_FILE" --profile operations run --rm backup
fi
if test -f "$release_store/current.env"; then cp -- "$release_store/current.env" "$release_store/previous.env"; fi
cp -- "$RELEASE_FILE" "$release_store/current.env"
compose up --detach --wait --wait-timeout 180 postgres provision-roles migrate web worker caddy
"$SCRIPT_DIR/health-check.sh"
echo "Staging deployment completed; first-business bootstrap was not invoked."

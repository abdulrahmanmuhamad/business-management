#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
STAGING_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd -P)"
REPO_ROOT="$(cd -- "$STAGING_DIR/../.." && pwd -P)"
COMPOSE_FILE="$STAGING_DIR/compose.yaml"
SECRETS_FILE="${BM_STAGING_SECRETS_FILE:-/opt/laila26/secrets/staging.env}"
RELEASE_FILE="${BM_RELEASE_FILE:-$STAGING_DIR/.release.env}"
PROJECT="laila26-staging"
[[ "$REPO_ROOT" != "/" && -f "$REPO_ROOT/package.json" && -f "$COMPOSE_FILE" ]] || { echo "Unsafe repository path." >&2; exit 1; }
compose() {
  docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$RELEASE_FILE" --file "$COMPOSE_FILE" "$@"
}
require_files() {
  test -f "$SECRETS_FILE" || { echo "Missing root-readable staging secret file." >&2; exit 1; }
  test -f "$RELEASE_FILE" || { echo "Missing exact release identity file." >&2; exit 1; }
}

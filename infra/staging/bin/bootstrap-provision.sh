#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
bootstrap_file="${BM_BOOTSTRAP_SECRETS_FILE:-/opt/laila26/secrets/bootstrap-once.env}"
test -f "$bootstrap_file" && test "$(stat -c '%a' "$bootstrap_file")" = "600" && test "$(stat -c '%U' "$bootstrap_file")" = "root" || { echo "Bootstrap secret file must be root-owned mode 0600." >&2; exit 1; }
docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$RELEASE_FILE" --env-file "$bootstrap_file" --file "$COMPOSE_FILE" --profile bootstrap run --rm --entrypoint node bootstrap-tool /opt/bm/infra/staging/ops/provision-bootstrap.mjs

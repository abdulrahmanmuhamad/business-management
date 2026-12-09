#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
compose ps
compose run --rm --no-deps migration-status >/dev/null
evidence_path="$(env_value "$DEPLOYMENT_FILE" BM_EVIDENCE_HOST_PATH)"
test -d "$evidence_path" && test -r "$evidence_path" || { echo "Evidence storage is not readable." >&2; exit 1; }
echo "Container status, evidence readability and read-only migration head verified."
# The existing reviewed status entry point also reports recovery facts. This
# needs no additional SSH helper privilege and mutates no host/provider state.
"$SCRIPT_DIR/recovery-status.sh"

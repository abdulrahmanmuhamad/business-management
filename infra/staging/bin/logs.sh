#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
lines="${1:-200}"
[[ "$lines" =~ ^[1-9][0-9]{0,3}$ ]] || { echo "Line count must be 1-9999." >&2; exit 1; }
compose logs --no-color --tail "$lines" caddy web worker postgres migration-status

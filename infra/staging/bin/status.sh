#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
compose ps
compose exec -T postgres psql --username postgres --dbname laila26_staging --tuples-only --no-align --command="SELECT 'database_sessions=' || count(*) FROM pg_stat_activity WHERE datname=current_database();"
compose exec -T web node -e "const f='/var/lib/laila26/private-evidence/.staging-write-probe';require('node:fs').writeFileSync(f,'probe',{flag:'wx',mode:0o600});require('node:fs').unlinkSync(f)"
compose run --rm migrate >/dev/null
echo "Database sessions, evidence read/write and migration head verified."

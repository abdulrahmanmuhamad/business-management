#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
node /opt/bm/packages/database/scripts/migrate.mjs
node /opt/bm/infra/staging/ops/finalize-runtime-grants.mjs
node /opt/bm/infra/staging/ops/verify-migrations.mjs

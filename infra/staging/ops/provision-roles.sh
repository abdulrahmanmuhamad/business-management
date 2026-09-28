#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
exec node /opt/bm/infra/staging/ops/provision-roles.mjs

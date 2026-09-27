#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
node /opt/bm/scripts/bootstrap-first-business.mjs
node /opt/bm/infra/staging/ops/verify-bootstrap.mjs

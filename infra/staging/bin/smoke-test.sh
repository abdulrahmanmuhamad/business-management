#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
"$SCRIPT_DIR/health-check.sh"
headers="$(curl --fail --silent --show-error --max-time 10 --head https://staging.laila26.com/sign-in)"
grep -qi '^strict-transport-security:' <<<"$headers"
grep -qi '^x-content-type-options: nosniff' <<<"$headers"
curl --fail --silent --show-error --max-time 10 https://staging.laila26.com/sign-in | grep -qi 'sign'
echo "Unauthenticated staging smoke test passed; no OTP was requested."

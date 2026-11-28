#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
"$SCRIPT_DIR/health-check.sh"
headers="$("$SCRIPT_DIR/profile-curl.sh" --head /sign-in)"
grep -qi '^strict-transport-security:' <<<"$headers"
grep -qi '^x-content-type-options: nosniff' <<<"$headers"
"$SCRIPT_DIR/profile-curl.sh" /sign-in | grep -qi 'sign'
echo "Unauthenticated staging smoke test passed; no OTP was requested."
"$SCRIPT_DIR/warm-up.sh" || echo "Warm-up skipped."

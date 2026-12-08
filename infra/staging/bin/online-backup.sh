#!/usr/bin/env bash
# Explicit source installation only. No writer stop, remote transfer or deletion.
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
lifecycle_lock
validate_release_images "$RELEASE_FILE"
test "$(id -u)" = 0 || { echo "Online capture wrapper requires the approved root operator." >&2; exit 1; }
test -n "${BM_ONLINE_PUBLICATION_ROOT:-}" && test -n "${BM_ONLINE_SIGNING_KEY_FILE:-}" || { echo "Explicit online publication root and signing key are required." >&2; exit 1; }
test -d "$BM_ONLINE_PUBLICATION_ROOT" && test ! -L "$BM_ONLINE_PUBLICATION_ROOT" || exit 1
test -f "$BM_ONLINE_SIGNING_KEY_FILE" && test ! -L "$BM_ONLINE_SIGNING_KEY_FILE" || exit 1
test "$(stat -c '%U:%g:%a' "$BM_ONLINE_SIGNING_KEY_FILE")" = root:10001:640 || { echo "Online signing key owner/group/mode must be root:10001:640." >&2; exit 1; }
mkdir -p /run/laila26-online
private="$(mktemp -d /run/laila26-online/capture.XXXXXXXX)"
cleanup() { rm -rf -- "$private"; }
trap cleanup EXIT INT TERM
chown root:10001 "$private"; chmod 0750 "$private"
export BM_ONLINE_CONFIGURATION_ROOT="$private/configuration" BM_ONLINE_RUNTIME_ROOT="$private/runtime"
install -d -o root -g 10001 -m 0750 "$BM_ONLINE_CONFIGURATION_ROOT" "$BM_ONLINE_RUNTIME_ROOT"
install -o root -g 10001 -m 0640 "$SECRETS_FILE" "$BM_ONLINE_CONFIGURATION_ROOT/staging.env"
install -o root -g 10001 -m 0640 "$DEPLOYMENT_FILE" "$BM_ONLINE_CONFIGURATION_ROOT/staging.deployment.env"
install -o root -g 10001 -m 0640 "$RELEASE_FILE" "$BM_ONLINE_CONFIGURATION_ROOT/release.env"
install -o root -g 10001 -m 0640 "$(env_value "$RELEASE_FILE" BM_CADDYFILE)" "$BM_ONLINE_CONFIGURATION_ROOT/Caddyfile"
export BM_CAPTURE_SOURCE="$(env_value "$RELEASE_FILE" BM_RELEASE_SHA)"
for kind in WEB WORKER OPS CADDY; do export "BM_CAPTURE_${kind}_IMAGE=$(env_value "$RELEASE_FILE" "BM_${kind}_IMAGE")"; done
export BM_CAPTURE_POSTGRES_IMAGE="$(docker inspect --format '{{.Config.Image}}' "$(compose ps --quiet postgres)")"
node --input-type=module - "$BM_ONLINE_RUNTIME_ROOT/runtime-identities.json" <<'JS'
import { writeFile } from 'node:fs/promises';
const images=Object.fromEntries(['web','worker','ops','postgres','caddy'].map(name=>[name,process.env[`BM_CAPTURE_${name.toUpperCase()}_IMAGE`]]));
await writeFile(process.argv[2],JSON.stringify({format:'bm-recovery-runtime-v1',source:process.env.BM_CAPTURE_SOURCE,images})+'\n',{mode:0o640,flag:'wx'});
JS
chown root:10001 "$BM_ONLINE_RUNTIME_ROOT/runtime-identities.json"
docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$DEPLOYMENT_FILE" --env-file "$RELEASE_FILE" \
  --file "$COMPOSE_FILE" --file "$STAGING_DIR/online.compose.yaml" run --rm --no-deps online-backup
echo "Online set sealed locally. Only independently verified remote receipt establishes an off-host point."

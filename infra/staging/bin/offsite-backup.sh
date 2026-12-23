#!/usr/bin/env bash
# One hourly off-site backup (owner, 23 Dec 2026). The site is not stopped. Started by laila26-offsite-backup.timer
# through "laila26-release offsite-backup". Set up once with setup-offsite-backup.sh; until then it does nothing.
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
test "$(id -u)" = 0 || { echo "The off-site backup runs as root." >&2; exit 1; }
CONFIG="${BM_OFFSITE_CONFIG:-/opt/laila26/config/offsite.json}"
KEYS="${BM_OFFSITE_KEYS:-/opt/laila26/secrets/offsite.env}"
export BM_OFFSITE_SPOOL="${BM_OFFSITE_SPOOL:-/opt/laila26/offsite/spool}"
export BM_OFFSITE_SIGNING_KEY="${BM_OFFSITE_SIGNING_KEY:-/opt/laila26/secrets/offsite-signing.pem}"
if ! test -f "$CONFIG" || ! test -f "$KEYS"; then echo "Off-site backup is not set up yet (setup-offsite-backup.sh)."; exit 0; fi
exec 8>>"${BM_OFFSITE_LOCK:-/run/lock/laila26-offsite.lock}"
flock --nonblock 8 || { echo "The previous off-site backup is still running; this hour is skipped."; exit 0; }
require_files
validate_release_images "$RELEASE_FILE"
umask 077
BM_OFFSITE_RUN="$(mktemp -d /run/laila26-offsite.XXXXXXXX)"; export BM_OFFSITE_RUN
trap 'rm -rf -- "$BM_OFFSITE_RUN"' EXIT
chown root:10001 "$BM_OFFSITE_RUN"; chmod 0750 "$BM_OFFSITE_RUN"
install -d -o root -g 10001 -m 0750 "$BM_OFFSITE_RUN/configuration" "$BM_OFFSITE_RUN/runtime"
install -o root -g 10001 -m 0640 "$SECRETS_FILE" "$BM_OFFSITE_RUN/configuration/staging.env"
install -o root -g 10001 -m 0640 "$DEPLOYMENT_FILE" "$BM_OFFSITE_RUN/configuration/staging.deployment.env"
install -o root -g 10001 -m 0640 "$RELEASE_FILE" "$BM_OFFSITE_RUN/configuration/release.env"
install -o root -g 10001 -m 0640 "$(env_value "$RELEASE_FILE" BM_CADDYFILE)" "$BM_OFFSITE_RUN/configuration/Caddyfile"
node "$STAGING_DIR/ops/run-offsite-backup.mjs" known "$CONFIG" > "$BM_OFFSITE_RUN/runtime/known.json"
chown root:10001 "$BM_OFFSITE_RUN/runtime/known.json"; chmod 0640 "$BM_OFFSITE_RUN/runtime/known.json"
# Only the capture shares the lock with deploys, so a long first upload never blocks a deploy (and the reverse).
(
  export BM_LIFECYCLE_LOCK_WAIT="${BM_OFFSITE_LOCK_WAIT:-900}"
  lifecycle_lock
  docker compose --project-name "$PROJECT" --env-file "$SECRETS_FILE" --env-file "$DEPLOYMENT_FILE" --env-file "$RELEASE_FILE" \
    --file "$COMPOSE_FILE" --file "$STAGING_DIR/offsite.compose.yaml" run --rm --no-deps -T offsite-capture
)
set -a; source "$KEYS"; set +a
node "$STAGING_DIR/ops/run-offsite-backup.mjs" publish "$CONFIG"

#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
test -f "$DEPLOYMENT_FILE" || { echo "Missing deployment profile file." >&2; exit 1; }
node "$STAGING_DIR/validate-deployment-profile.mjs" "$DEPLOYMENT_FILE" >/dev/null
archive_verify=""
if git -C "$REPO_ROOT" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  sha="$(git -C "$REPO_ROOT" rev-parse HEAD)"
  test -z "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=no)" || { echo "Tracked checkout must be clean before an image build." >&2; exit 1; }
  test -z "$(git -C "$REPO_ROOT" status --porcelain --untracked-files=normal -- packages/database/migrations)" || { echo "Migration inventory must match the approved source, including untracked files." >&2; exit 1; }
  node "$STAGING_DIR/ops/source-migration-head.mjs" verify-git "$REPO_ROOT"
else
  archive="${BM_SOURCE_ARCHIVE:-}"; expected_archive_sha="${BM_SOURCE_ARCHIVE_SHA256:-}"; sha="${BM_SOURCE_COMMIT:-}"
  test -f "$archive" && [[ "$expected_archive_sha" =~ ^[0-9a-f]{64}$ ]] && [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "Archive-mode build requires exact source archive, SHA-256 and commit identity." >&2; exit 1; }
  test "$(sha256sum "$archive" | cut -d' ' -f1)" = "$expected_archive_sha" || { echo "Source archive checksum mismatch." >&2; exit 1; }
  archive_verify="$(mktemp -d)"
  trap 'rm -rf -- "$archive_verify"' EXIT INT TERM
  tar --extract --gzip --file "$archive" --directory "$archive_verify" --no-same-owner --no-same-permissions
  diff --recursive --brief --no-dereference --exclude=node_modules --exclude=.next --exclude=dist --exclude=.local --exclude=coverage --exclude=playwright-report --exclude=test-results "$archive_verify" "$REPO_ROOT" >/dev/null || { echo "Working tree does not match the authenticated source archive." >&2; exit 1; }
fi
[[ "$sha" =~ ^[0-9a-f]{40}$ ]] || exit 1
migration_head="$(find "$REPO_ROOT/packages/database/migrations" -maxdepth 1 -type f -name '[0-9][0-9][0-9]_*.sql' -printf '%f\n' | sort | tail -n 1)"
test "$migration_head" = "$(node "$STAGING_DIR/ops/source-migration-head.mjs" head)" || { echo "Migration head is invalid." >&2; exit 1; }
work="$(mktemp -d)"
cleanup() { rm -rf -- "$work"; test -z "$archive_verify" || rm -rf -- "$archive_verify"; }
trap cleanup EXIT INT TERM
for image in web worker ops; do
  docker buildx build --load --pull=false --provenance=false --build-arg "VCS_REF=$sha" \
    --metadata-file "$work/$image.json" --tag "laila26-$image:$sha" \
    --file "$REPO_ROOT/infra/docker/$image.Dockerfile" "$REPO_ROOT"
  digest="$(node "$STAGING_DIR/ops/build-digest.mjs" "$work/$image.json")"
  printf '%s' "$digest" >"$work/$image.digest"
  test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.source"}}' "laila26-$image:$sha")" = "https://github.com/abdulrahmanmuhamad/business-management"
  test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "laila26-$image:$sha")" = "$sha"
  test "$(docker image inspect --format '{{.Config.User}}' "laila26-$image:$sha")" = "10001:10001"
done
web_digest="$(cat "$work/web.digest")"; worker_digest="$(cat "$work/worker.digest")"; ops_digest="$(cat "$work/ops.digest")"
caddy_digest="sha256:4c6e91c6ed0e2fa03efd5b44747b625fec79bc9cd06ac5235a779726618e530d"
caddy_source="$(env_value "$DEPLOYMENT_FILE" BM_CADDYFILE_SOURCE)"
test -f "$caddy_source" || { echo "Selected Caddyfile source is absent." >&2; exit 1; }
record_dir="$RELEASE_STORE/records/$sha"
install -d -m 0755 -- "$record_dir"
install -m 0444 -- "$caddy_source" "$record_dir/Caddyfile"
caddy_sha="$(sha256sum "$record_dir/Caddyfile" | cut -d' ' -f1)"
release_tmp="$RELEASE_FILE.tmp"
{
  printf 'BM_RELEASE_FORMAT=laila26-staging-release-v2\nBM_RELEASE_SHA=%s\nBM_MIGRATION_HEAD=%s\n' "$sha" "$migration_head"
  printf 'BM_WEB_IMAGE=laila26-web@%s\nBM_WEB_DIGEST=%s\n' "$web_digest" "$web_digest"
  printf 'BM_WORKER_IMAGE=laila26-worker@%s\nBM_WORKER_DIGEST=%s\n' "$worker_digest" "$worker_digest"
  printf 'BM_OPS_IMAGE=laila26-ops@%s\nBM_OPS_DIGEST=%s\n' "$ops_digest" "$ops_digest"
  printf 'BM_CADDY_IMAGE=caddy:2.10.2-alpine@%s\nBM_CADDY_DIGEST=%s\n' "$caddy_digest" "$caddy_digest"
  printf 'BM_CADDYFILE=%s\nBM_CADDYFILE_SHA256=%s\n' "$record_dir/Caddyfile" "$caddy_sha"
  for name in COMPOSE_PROJECT_NAME STAGING_HOST BM_HTTP_BIND BM_HTTP_PORT BM_HTTPS_BIND BM_HTTPS_PORT BETTER_AUTH_URL BM_EVIDENCE_HOST_PATH BM_BACKUP_HOST_PATH BM_RESTORE_HOST_PATH BACKUP_AGE_IDENTITY_HOST_PATH BM_MAIL_EGRESS_NETWORK; do
    printf '%s=%s\n' "$name" "$(env_value "$DEPLOYMENT_FILE" "$name")"
  done
} >"$release_tmp"
chmod 0600 "$release_tmp"
node "$STAGING_DIR/ops/validate-release-record.mjs" "$release_tmp" >/dev/null
mv -- "$release_tmp" "$RELEASE_FILE"
echo "Built digest-bound staging images and immutable release record for $sha."

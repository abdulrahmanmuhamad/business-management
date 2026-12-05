#!/usr/bin/env bash
# Frees disk on the staging host (owner, 4 Dec 2026: the host filled with old release images and build cache and
# preflight's 20 GiB check blocked a deploy). Runs on its own ("prune" step) and before every build.
# Keeps: the images of the release being built/deployed (BM_SOURCE_COMMIT), of the current, previous and pending
# releases (rollback needs current and previous), and of every container that exists. Deletes other laila26-web,
# -worker and -ops images, dangling layers and build cache. Never touches the database, files, backups or releases.
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
lifecycle_lock

free_gib() { df -Pk / | awk 'NR==2 {printf "%.1f", $4/1048576}'; }
echo "Free before: $(free_gib) GiB"

declare -A keep=()
candidate="${BM_SOURCE_COMMIT:-}"
[[ "$candidate" =~ ^[0-9a-f]{40}$ ]] && keep["$candidate"]=1
for name in current previous pending; do
  file="$RELEASE_STORE/$name.env"
  if test -f "$file"; then
    sha="$(env_value "$file" BM_RELEASE_SHA 2>/dev/null || true)"
    [[ "$sha" =~ ^[0-9a-f]{40}$ ]] && keep["$sha"]=1
  fi
done
while read -r cid; do
  test -n "$cid" || continue
  rev="$(docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$cid" 2>/dev/null || true)"
  [[ "$rev" =~ ^[0-9a-f]{40}$ ]] && keep["$rev"]=1
done < <(docker ps -aq)
echo "Keeping releases: ${!keep[*]}"

removed=0
while read -r ref id; do
  test -n "$id" || continue
  rev="$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$id" 2>/dev/null || true)"
  [[ -n "$rev" && -n "${keep[$rev]:-}" ]] && continue
  if docker image rm "$ref" >/dev/null 2>&1; then removed=$((removed + 1)); fi
done < <(docker image ls --format '{{.Repository}}:{{.Tag}} {{.ID}}' | grep -E '^laila26-(web|worker|ops):' || true)
echo "Removed $removed old application image tag(s)."

docker image prune -f >/dev/null
# Recent build cache speeds the next build; drop it all only when space is still short.
docker builder prune -af --filter until=72h >/dev/null 2>&1 || true
free_kb="$(df -Pk / | awk 'NR==2 {print $4}')"
if test "$free_kb" -lt 41943040; then docker builder prune -af >/dev/null 2>&1 || true; fi
echo "Free after: $(free_gib) GiB"

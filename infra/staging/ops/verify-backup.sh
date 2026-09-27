#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
[[ "${BACKUP_SET:-}" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "BACKUP_SET is unsafe." >&2; exit 1; }
set_dir="/backups/$BACKUP_SET"
test -f "$set_dir/manifest.json" && test -f "$set_dir/database.dump.age" && test -f "$set_dir/private-evidence.tar.gz.age"
(cd "$set_dir" && sha256sum --check <(node /opt/bm/infra/staging/ops/manifest-checksums.mjs manifest.json))
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/database.dump.age" | pg_restore --list >/dev/null
age --decrypt --identity /run/secrets/backup-age-identity "$set_dir/private-evidence.tar.gz.age" | tar --list --gzip >/dev/null
test ! -e "$set_dir/database.dump" && test ! -e "$set_dir/private-evidence.tar.gz"
echo "Encrypted backup artifacts verified: $BACKUP_SET"

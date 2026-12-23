#!/usr/bin/env bash
# One-time setup of the hourly off-site backup (owner, 23 Dec 2026). Run by the owner on the server, once:
#   sudo bash /opt/laila26/releases/src/<running commit>/infra/staging/bin/setup-offsite-backup.sh
# It asks for the Backblaze master key without showing it, creates the locked storage and three limited keys, installs
# the hourly timer and makes the first backup. The master key is not saved. Nothing existing is changed or deleted.
set -Eeuo pipefail
umask 077
ROOT="${BM_OFFSITE_ROOT:-/opt/laila26}"
STAGING_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd -P)"
test "$(id -u)" = 0 || { echo "Run this with sudo." >&2; exit 1; }
for file in "$ROOT/config/offsite.json" "$ROOT/secrets/offsite.env" "$ROOT/secrets/offsite-signing.pem"; do
  test ! -e "$file" || { echo "Already set up ($file exists). Nothing was changed." >&2; exit 1; }
done
test -d "$ROOT/config" && test -d "$ROOT/secrets" || { echo "This is not the staging server ($ROOT is missing)." >&2; exit 1; }
read -r -p "Backblaze master key ID: " BM_MASTER_KEY_ID
read -r -s -p "Backblaze master key (not shown): " BM_MASTER_KEY; echo
install -d -o root -g root -m 0700 "$ROOT/offsite" "$ROOT/offsite/state"
chmod 0711 "$ROOT/offsite"
install -d -o 10001 -g 10001 -m 0700 "$ROOT/offsite/spool"
BM_MASTER_KEY_ID="$BM_MASTER_KEY_ID" BM_MASTER_KEY="$BM_MASTER_KEY" node "$STAGING_DIR/ops/run-offsite-setup.mjs" "$ROOT"
unset BM_MASTER_KEY_ID BM_MASTER_KEY
chown root:10001 "$ROOT/secrets/offsite-signing.pem"; chmod 0640 "$ROOT/secrets/offsite-signing.pem"
read -r -p "Saved the details above? Press Enter to clear the screen and make the first backup. " _
clear || true
install -o root -g root -m 0755 "$STAGING_DIR/bin/laila26-release" /usr/local/sbin/laila26-release
for unit in laila26-offsite-backup.service laila26-offsite-backup.timer; do install -o root -g root -m 0644 "$STAGING_DIR/systemd/$unit" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
echo "Making the first backup. It uploads every photo once and can take several minutes..."
systemctl start laila26-offsite-backup.service || { journalctl -u laila26-offsite-backup.service -n 15 --no-pager; echo "The first backup failed. The hourly timer was not switched on." >&2; exit 1; }
systemctl enable --now laila26-offsite-backup.timer
journalctl -u laila26-offsite-backup.service -n 3 --no-pager
echo "Done. The off-site backup now runs every hour."

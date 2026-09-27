#!/usr/bin/env bash
set -Eeuo pipefail
test "$(id -u)" -eq 0 || { echo "Schedule installation requires root." >&2; exit 1; }
source_dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../systemd" && pwd -P)"
for unit in laila26-staging-backup.service laila26-staging-backup.timer laila26-staging-alert.service laila26-staging-alert.timer; do install -o root -g root -m 0644 -- "$source_dir/$unit" "/etc/systemd/system/$unit"; done
systemctl daemon-reload
systemctl enable --now laila26-staging-backup.timer laila26-staging-alert.timer
echo "Staging backup/retention and local alert schedules installed."

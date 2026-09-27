#!/usr/bin/env bash
set -Eeuo pipefail
test "$(id -u)" -eq 0 || { echo "Schedule removal requires root." >&2; exit 1; }
systemctl disable --now laila26-staging-backup.timer laila26-staging-alert.timer
for unit in laila26-staging-backup.service laila26-staging-backup.timer laila26-staging-alert.service laila26-staging-alert.timer; do rm -f -- "/etc/systemd/system/$unit"; done
systemctl daemon-reload
echo "Staging schedules removed; backups and deployment data were retained."

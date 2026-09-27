#!/usr/bin/env bash
set -Eeuo pipefail
systemctl --no-pager status laila26-staging-backup.timer laila26-staging-alert.timer
systemctl --no-pager list-timers laila26-staging-backup.timer laila26-staging-alert.timer

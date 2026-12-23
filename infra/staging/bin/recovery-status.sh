#!/usr/bin/env bash
# OP-01 (SA-05): read-only report of the actual recovery position on this host, for the dated recovery inventory.
# It changes nothing: no backup, no restore, no deletion, no provider contact, no credential use. It prints only
# names, times, sizes and yes/no facts; never file contents, keys, secrets or business data.
#   - the backup and alert timers (installed? enabled? last/next run)
#   - the newest coordinated backup sets, their age, size and whether a verification receipt exists
#   - off-host, restore-verified and owner-approved markers per set (retention prerequisites)
#   - free space where backups live
# Usage (operator on the staging host): bash infra/staging/bin/recovery-status.sh
set -Euo pipefail
source "$(dirname "$0")/common.sh"
root="$(env_value "$DEPLOYMENT_FILE" BM_BACKUP_HOST_PATH 2>/dev/null || echo /opt/laila26/backups)"
receipts="$BACKUP_RECEIPTS"
approvals=/opt/laila26/retention-approvals
now="$(date -u +%s)"
echo "Recovery position report (read-only) at $(date -u +%Y-%m-%dT%H:%M:%SZ) on $(hostname)"
echo "Targets: RPO <= 15 min, full-service RTO <= 4 h (D-11)"
echo
echo "== Schedules"
for unit in laila26-offsite-backup.timer laila26-staging-backup.timer laila26-staging-alert.timer; do
  if systemctl cat "$unit" >/dev/null 2>&1; then
    echo "$unit: installed, enabled=$(systemctl is-enabled "$unit" 2>/dev/null || echo unknown), active=$(systemctl is-active "$unit" 2>/dev/null || echo unknown)"
    systemctl show "$unit" -p LastTriggerUSec -p NextElapseUSecRealtime 2>/dev/null | sed 's/^/  /'
  else
    echo "$unit: NOT installed (no scheduled run exists)"
  fi
done
echo
echo "== Hourly off-site backup"
offsite_status="${BM_OFFSITE_STATE:-/opt/laila26/offsite/state}/status.json"
if [ -r "$offsite_status" ]; then
  # Written only after every file and the set itself were uploaded, read back and compared.
  node -e 'const s=JSON.parse(require("fs").readFileSync(process.argv[1]));console.log(`newest complete: ${s.id}  age=${Math.floor((Date.now()-Date.parse(s.boundary))/60000)}min  files=${s.fileCount}  kept as ${s.tier}`)' "$offsite_status" || echo "status file could not be read"
else
  echo "no complete off-site backup recorded on this host"
fi
echo
echo "== Coordinated backup sets in $root (newest 10)"
if [ -d "$root" ]; then
  find "$root" -mindepth 1 -maxdepth 1 -type d -name '20*' -printf '%f\n' 2>/dev/null | sort -r | head -10 | while read -r set; do
    stamp="${set%%-*}"   # YYYYMMDDTHHMMSSZ from the set's own name, not a file time
    when="$(date -u -d "${stamp:0:4}-${stamp:4:2}-${stamp:6:2}T${stamp:9:2}:${stamp:11:2}:${stamp:13:2}Z" +%s 2>/dev/null || echo 0)"
    age=$(( (now - when) / 60 ))
    size="$(du -sh "$root/$set" 2>/dev/null | cut -f1)"
    verified=no; [ -f "$receipts/$set.verified" ] && verified=yes
    offhost=no; [ -e "$approvals/$set.offhost-verified" ] && offhost=yes
    restore=no; [ -e "$approvals/$set.restore-verified" ] && restore=yes
    echo "$set  age=${age}min  size=$size  verified-receipt=$verified  offhost-verified=$offhost  restore-verified=$restore"
  done
  echo "Total sets: $(find "$root" -mindepth 1 -maxdepth 1 -type d -name '20*' | wc -l)"
else
  echo "Backup root not found."
fi
echo
echo "== Space"
df -h "$root" 2>/dev/null | tail -1
echo
echo "Off-host copies are counted only from offhost-verified markers written after a real provider copy was checked."
echo "A local timestamp or a same-host copy is never counted as off-host recovery."

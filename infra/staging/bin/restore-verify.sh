#!/usr/bin/env bash
set -Eeuo pipefail
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
backup_set="${1:-}"
[[ "$backup_set" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$ ]] || { echo "Supply an exact backup set name." >&2; exit 1; }
export BACKUP_SET="$backup_set"
case "${2:-}" in
  "")
    test "$#" -eq 1 || { echo "Unexpected restore arguments." >&2; exit 1; }
    require_recovery_files
    compose --profile operations run --rm restore-verify
    ;;
  --historical-release)
    test "$#" -eq 3 || { echo "Supply the historical release record after --historical-release." >&2; exit 1; }
    # The selected strict candidate record supplies corrected code and runtime paths.
    require_files
    validate_release_images "$RELEASE_FILE"
    historical_release="$3"
    test -f "$historical_release" || { echo "Historical release record is absent." >&2; exit 1; }
    node "$STAGING_DIR/ops/validate-release-record.mjs" "$historical_release" --recovery >/dev/null
    historical_sha="$(env_value "$historical_release" BM_RELEASE_SHA)"
    historical_head="$(env_value "$historical_release" BM_MIGRATION_HEAD)"
    case "$historical_head" in
      052_v1_controlled_user_enrollment.sql|053_v1_daily_operations_readiness.sql|054_v1_transaction_lifecycle.sql|055_v1_daily_operations_qa_remediation.sql|057_v1_operations_admin_ux_qa_remediation.sql|058_employee_operations_defaults_and_schedule_picker.sql|059_personal_entries_capability_ux.sql|060_schedule_override_coverage_ux.sql|061_schedule_coverage_qa_remediation.sql|064_weekly_workforce_privacy_remediation.sql|067_bm021_ebt_shift_contributions.sql) ;;
      *) node "$STAGING_DIR/ops/source-migration-head.mjs" historical-program-head "$historical_head" || { echo "Historical restore requires a reviewed historical migration record." >&2; exit 1; } ;;
    esac
    test "${backup_set##*-}" = "${historical_sha:0:12}" || { echo "Backup set does not match the historical release." >&2; exit 1; }
    test "$PROJECT" = "$(env_value "$RELEASE_FILE" COMPOSE_PROJECT_NAME)" || { echo "Restore project contradicts the candidate record." >&2; exit 1; }
    for name in COMPOSE_PROJECT_NAME STAGING_HOST BM_EVIDENCE_HOST_PATH BM_BACKUP_HOST_PATH BM_RESTORE_HOST_PATH BACKUP_AGE_IDENTITY_HOST_PATH; do
      test "$(env_value "$historical_release" "$name")" = "$(env_value "$RELEASE_FILE" "$name")" || { echo "Historical restore scope mismatch: $name." >&2; exit 1; }
    done
    # Override only expected backup identity; retain the candidate image and mounts.
    compose --profile operations run --rm -T \
      --env "EXPECTED_RELEASE_SHA=$historical_sha" \
      --env "EXPECTED_MIGRATION_HEAD=$historical_head" \
      restore-verify
    ;;
  *) echo "Unsupported restore mode." >&2; exit 1 ;;
esac

#!/usr/bin/env bash
set -Eeuo pipefail
umask 077
test -n "${BACKUP_AGE_RECIPIENT:-}" || { echo "BACKUP_AGE_RECIPIENT is required." >&2; exit 1; }
test "${BACKUP_WRITERS_QUIESCED:-}" = "true" || { echo "Writers must be quiesced before backup." >&2; exit 1; }
[[ "${BM_RELEASE_SHA:-}" =~ ^[0-9a-f]{40}$ ]] || { echo "Exact release SHA is required." >&2; exit 1; }
case "${BM_MIGRATION_HEAD:-}" in
  052_v1_controlled_user_enrollment.sql|053_v1_daily_operations_readiness.sql|054_v1_transaction_lifecycle.sql|055_v1_daily_operations_qa_remediation.sql|057_v1_operations_admin_ux_qa_remediation.sql|058_employee_operations_defaults_and_schedule_picker.sql|059_personal_entries_capability_ux.sql|060_schedule_override_coverage_ux.sql|061_schedule_coverage_qa_remediation.sql|062_schedule_publication_review_receipts.sql|064_weekly_workforce_privacy_remediation.sql|067_bm021_ebt_shift_contributions.sql|068_bm021_assignment_ebt_reads.sql|075_bm019_pnc_reconciliation.sql|076_bm024b_pos_sales_readback.sql|077_bm025_dashboard_settings.sql|079_bm025_supported_currency_precision.sql|084_bm026_notification_detail_current_day.sql|085_bm027_operational_reporting.sql|086_bm027_pnc_report_freshness.sql|087_bm027_report_actor_envelope.sql|088_bm027_support_payroll_fields.sql|089_bm027_module_settings_freshness.sql|090_bm027_authorized_calendar_metadata.sql|091_bm027_report_discovery.sql|092_bm027_report_location_identity.sql|093_pos_void_lock_compatibility.sql|094_retained_personal_timekeeping.sql|095_bounded_dashboard_period.sql|096_bounded_permission_ancestry.sql|097_day_scoped_operation_heads.sql|098_bounded_report_notification_target.sql|099_scoped_support_schedule_reads.sql|109_owner_confirmation_reversal.sql|110_employee_report_upload_on_duty.sql|111_employee_report_upload_finish.sql|112_shift_only_switch_and_grace.sql|113_shift_only_entry_gate.sql|114_reporting_schedule_single_enqueue.sql|115_my_shift_status.sql|116_report_replacement_rules.sql|117_pnc_auto_post.sql|118_calendar_shift_pattern.sql|119_calendar_drafts_and_publish.sql|120_calendar_copy_drafts.sql|121_calendar_overrides_and_builder_guard.sql|122_pos_report_reminders.sql|123_entry_photos.sql|124_fuel_tank_capacity.sql|125_entry_photos_ready_at_upload.sql|126_pnc_safe_and_entry_photo_viewers.sql|127_team_pay_summary.sql|128_cash_settings_and_alerts.sql|129_no_overlapping_shifts_and_duplicate_staff.sql|130_server_work_clock.sql|131_employee_day_photos.sql|132_end_record_with_open_clock.sql|133_end_record_keeps_saved_work.sql|134_ended_duplicate_records_stop_blocking.sql|135_shifts_outside_calendar.sql|136_fuel_ledger.sql|137_fuel_invoices.sql|138_ebt_shift_entries.sql|139_pnc_receipt_days.sql|140_vendor_directory.sql|141_hours_redesign.sql|142_pay_redesign.sql|143_one_record_per_person.sql|144_lottery_redesign.sql|145_sales_history.sql|146_guest_employees.sql|147_fuel_start_change.sql|148_documents.sql|149_cash_reconciliation.sql|150_calendar_autocopy.sql|151_bank_owner_owed_clockout.sql|152_pnc_photo_checked_at_upload.sql|153_role_change_keeps_locations.sql|154_manager_full_access.sql|155_pnc_receipt_day_and_reader_timeout.sql|156_void_summary_skips_unbuildable_day.sql|157_manager_setup_access.sql|158_manager_sees_multi_store_people.sql|159_one_open_invitation_per_email.sql|160_pos_day_reports_and_tills.sql|161_pos_day_report_gallons.sql|162_pos_sales_range.sql|163_business_day_cutoff_transition.sql|164_pos_canvas_details.sql|165_accountant_access.sql|166_month_close.sql|167_accountant_mail_details.sql|168_station_fuel_model.sql|169_fuel_delivery_invoices.sql|170_accountant_pages.sql|171_accountant_pay_cash_lottery.sql|172_quickbooks.sql|173_quickbooks_pause_and_payroll_privacy.sql|174_pos_payout_privacy_mail_recheck_one_reopening.sql|175_operational_report_uses_pos_day_reports.sql|176_quickbooks_safe_sending.sql|178_pos_rescan_review_and_cost_photos.sql|179_pos_accepted_waiting_and_old_cost_photos.sql|180_my_work_and_pnc_sign.sql|181_speed_money_out_and_unread.sql|182_notices_done_filters_mark_all.sql|183_accountant_changes_paging_and_delivery_status.sql|184_pay_read_indexes.sql|185_cash_retries_checked.sql|186_same_name_people_by_id.sql|187_invoice_form_during_reopen.sql|188_delegated_invites_and_store_dates.sql|189_closed_month_versions.sql|190_pay_row_once.sql|191_notice_details.sql|192_notice_details_labels.sql|193_void_notice_total.sql|194_closed_month_copies.sql|195_pay_once_and_schedule_from_next_period.sql|196_pnc_reason_fits_the_difference.sql|197_cash_retries_exact.sql|198_overtime_by_monday_week.sql|199_document_upload_once.sql) ;;
  *) echo "A supported exact migration head is required." >&2; exit 1 ;;
esac
[[ "${BACKUP_BOUNDARY_STARTED_AT:-}" =~ ^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}Z$ ]] || { echo "Backup boundary is required." >&2; exit 1; }
node /opt/bm/infra/staging/ops/configure-pg.mjs POSTGRES_ADMIN_DATABASE_URL
set -a; source /tmp/pg.env; set +a
stamp="$(date -u +%Y%m%dT%H%M%SZ)"; backup_set="${stamp}-${BM_RELEASE_SHA:0:12}"; set_dir="/backups/$backup_set"
mkdir -m 0700 -- "$set_dir"
manifest_plaintext="$(mktemp)"; export manifest_plaintext backup_set
cleanup() { rm -f -- "$manifest_plaintext"; test "${complete:-false}" = true || rm -rf -- "$set_dir"; }
trap cleanup EXIT INT TERM
pg_dump --format=custom --no-password | age --recipient "$BACKUP_AGE_RECIPIENT" --output "$set_dir/database.dump.age"
tar --create --gzip --directory=/evidence . | age --recipient "$BACKUP_AGE_RECIPIENT" --output "$set_dir/private-evidence.tar.gz.age"
test -s "$set_dir/database.dump.age" && test -s "$set_dir/private-evidence.tar.gz.age"
migration_head="$(psql --no-password --tuples-only --no-align --command='SELECT max(name) FROM bm_migrations.applied')"
test "$migration_head" = "$BM_MIGRATION_HEAD"
read -r evidence_tree_sha evidence_file_count < <(node /opt/bm/infra/staging/ops/evidence-tree-hash.mjs /evidence)
db_sha="$(sha256sum "$set_dir/database.dump.age" | cut -d' ' -f1)"; db_size="$(stat --format=%s "$set_dir/database.dump.age")"
evidence_sha="$(sha256sum "$set_dir/private-evidence.tar.gz.age" | cut -d' ' -f1)"; evidence_size="$(stat --format=%s "$set_dir/private-evidence.tar.gz.age")"
boundary_completed_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
export migration_head evidence_tree_sha evidence_file_count db_sha db_size evidence_sha evidence_size boundary_completed_at
node /opt/bm/infra/staging/ops/write-backup-manifest.mjs
age --recipient "$BACKUP_AGE_RECIPIENT" --output "$set_dir/manifest.json.age" "$manifest_plaintext"
chmod 0600 "$set_dir"/*.age
complete=true
echo "Encrypted coordinated backup set created: $backup_set"

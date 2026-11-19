import { readFileSync } from "node:fs";
const manifest = JSON.parse(readFileSync(process.argv[2], "utf8"));
const exactKeys = (object, keys) => Object.keys(object).sort().join("\n") === keys.toSorted().join("\n");
if (!exactKeys(manifest, ["format", "backup_set", "release_sha", "migration_head", "boundary", "evidence_tree", "artifacts"]) || manifest.format !== "laila26-staging-backup-v2") throw new Error("Backup manifest schema is invalid.");
if (manifest.backup_set !== process.env.BACKUP_SET || !/^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{12}$/u.test(manifest.backup_set)) throw new Error("Backup set identity does not match its directory.");
const supportedBackupHeads = new Set([
  "052_v1_controlled_user_enrollment.sql",
  "053_v1_daily_operations_readiness.sql",
  "054_v1_transaction_lifecycle.sql",
  "055_v1_daily_operations_qa_remediation.sql",
  "057_v1_operations_admin_ux_qa_remediation.sql",
  "058_employee_operations_defaults_and_schedule_picker.sql",
  "059_personal_entries_capability_ux.sql",
  "060_schedule_override_coverage_ux.sql",
  "061_schedule_coverage_qa_remediation.sql",
  "062_schedule_publication_review_receipts.sql",
  "064_weekly_workforce_privacy_remediation.sql",
  "067_bm021_ebt_shift_contributions.sql",
  "068_bm021_assignment_ebt_reads.sql",
  // Current candidate backup/restore, not approval as a historical release.
  "075_bm019_pnc_reconciliation.sql",
  "076_bm024b_pos_sales_readback.sql",
  "077_bm025_dashboard_settings.sql",
  "079_bm025_supported_currency_precision.sql",
  "084_bm026_notification_detail_current_day.sql",
  "085_bm027_operational_reporting.sql",
  "086_bm027_pnc_report_freshness.sql",
  "087_bm027_report_actor_envelope.sql",
  "088_bm027_support_payroll_fields.sql",
  "089_bm027_module_settings_freshness.sql",
  "090_bm027_authorized_calendar_metadata.sql",
  "091_bm027_report_discovery.sql",
  "092_bm027_report_location_identity.sql",
  "093_pos_void_lock_compatibility.sql",
  "094_retained_personal_timekeeping.sql",
  "095_bounded_dashboard_period.sql",
  "096_bounded_permission_ancestry.sql",
  "097_day_scoped_operation_heads.sql",
  "098_bounded_report_notification_target.sql",
  "099_scoped_support_schedule_reads.sql",
  "109_owner_confirmation_reversal.sql",
  "110_employee_report_upload_on_duty.sql",
  "111_employee_report_upload_finish.sql",
  "112_shift_only_switch_and_grace.sql",
  "113_shift_only_entry_gate.sql",
  "114_reporting_schedule_single_enqueue.sql",
  "115_my_shift_status.sql",
  "116_report_replacement_rules.sql",
  "117_pnc_auto_post.sql",
  "118_calendar_shift_pattern.sql",
  "119_calendar_drafts_and_publish.sql",
  "120_calendar_copy_drafts.sql",
  "121_calendar_overrides_and_builder_guard.sql",
  "122_pos_report_reminders.sql",
  "123_entry_photos.sql",
  "124_fuel_tank_capacity.sql",
  "125_entry_photos_ready_at_upload.sql",
  "126_pnc_safe_and_entry_photo_viewers.sql",
  "127_team_pay_summary.sql",
  "128_cash_settings_and_alerts.sql",
  "129_no_overlapping_shifts_and_duplicate_staff.sql",
  "130_server_work_clock.sql",
  "131_employee_day_photos.sql",
  "132_end_record_with_open_clock.sql",
  "133_end_record_keeps_saved_work.sql",
  "134_ended_duplicate_records_stop_blocking.sql",
  "135_shifts_outside_calendar.sql",
  "136_fuel_ledger.sql",
  "137_fuel_invoices.sql",
  "138_ebt_shift_entries.sql",
  "139_pnc_receipt_days.sql",
  "140_vendor_directory.sql",
  "141_hours_redesign.sql",
  "142_pay_redesign.sql",
  "143_one_record_per_person.sql",
  "144_lottery_redesign.sql",
  "145_sales_history.sql",
  "146_guest_employees.sql",
  "147_fuel_start_change.sql",
  "148_documents.sql",
  "149_cash_reconciliation.sql",
  "150_calendar_autocopy.sql",
  "151_bank_owner_owed_clockout.sql",
  "152_pnc_photo_checked_at_upload.sql",
  "153_role_change_keeps_locations.sql",
  "154_manager_full_access.sql",
  "155_pnc_receipt_day_and_reader_timeout.sql",
  "156_void_summary_skips_unbuildable_day.sql",
  "157_manager_setup_access.sql",
  "158_manager_sees_multi_store_people.sql",
  "159_one_open_invitation_per_email.sql",
  "160_pos_day_reports_and_tills.sql",
  "161_pos_day_report_gallons.sql",
  "162_pos_sales_range.sql",
  "163_business_day_cutoff_transition.sql",
  "164_pos_canvas_details.sql"
]);
if (!/^[0-9a-f]{40}$/u.test(manifest.release_sha) || !supportedBackupHeads.has(manifest.migration_head)) throw new Error("Backup release identity is invalid.");
if (!exactKeys(manifest.boundary, ["started_at", "completed_at", "writers_quiesced"]) || manifest.boundary.writers_quiesced !== true || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(manifest.boundary.started_at) || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/u.test(manifest.boundary.completed_at) || manifest.boundary.completed_at < manifest.boundary.started_at) throw new Error("Coordinated backup boundary is invalid.");
if (!exactKeys(manifest.evidence_tree, ["sha256", "file_count"]) || !/^[0-9a-f]{64}$/u.test(manifest.evidence_tree.sha256) || !Number.isSafeInteger(manifest.evidence_tree.file_count) || manifest.evidence_tree.file_count < 0) throw new Error("Evidence tree identity is invalid.");
if (!Array.isArray(manifest.artifacts) || manifest.artifacts.length !== 2) throw new Error("Backup artifact inventory is incomplete.");
const expected = ["database.dump.age", "private-evidence.tar.gz.age"];
for (const [index, artifact] of manifest.artifacts.entries()) {
  if (!exactKeys(artifact, ["name", "sha256", "size_bytes"]) || artifact.name !== expected[index] || !/^[0-9a-f]{64}$/u.test(artifact.sha256) || !Number.isSafeInteger(artifact.size_bytes) || artifact.size_bytes <= 0) throw new Error("Backup artifact identity is invalid.");
}
if (process.env.EXPECTED_RELEASE_SHA && manifest.release_sha !== process.env.EXPECTED_RELEASE_SHA) throw new Error("Backup release does not match the expected release.");
if (process.env.EXPECTED_MIGRATION_HEAD && manifest.migration_head !== process.env.EXPECTED_MIGRATION_HEAD) throw new Error("Backup migration head does not match the expected head.");
for (const artifact of manifest.artifacts) process.stdout.write(`${artifact.sha256} ${artifact.size_bytes} ${artifact.name}\n`);
process.stderr.write(`${manifest.evidence_tree.sha256} ${manifest.evidence_tree.file_count}\n`);

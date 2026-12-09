import { readFileSync, realpathSync } from "node:fs";
import { parseEnv } from "node:util";
import { posix } from "node:path";
import { sourceMigrationInventory, isProgramMigrationHead } from "./source-migration-head.mjs";

const path = process.argv[2];
if (!path) throw new Error("Release record path is required.");
const env = parseEnv(readFileSync(path, "utf8"));
const options = new Set(process.argv.slice(3));
for (const option of options) if (!["--recovery", "--verify-caddyfile"].includes(option)) throw new Error("Release validation mode is invalid.");
const currentRequired = [
  "BM_RELEASE_FORMAT", "BM_RELEASE_SHA", "BM_MIGRATION_HEAD", "BM_WEB_IMAGE", "BM_WEB_DIGEST",
  "BM_WORKER_IMAGE", "BM_WORKER_DIGEST", "BM_OPS_IMAGE", "BM_OPS_DIGEST", "BM_CADDY_IMAGE",
  "BM_CADDY_DIGEST", "BM_CADDYFILE", "BM_CADDYFILE_SHA256", "COMPOSE_PROJECT_NAME", "STAGING_HOST",
  "BM_HTTP_BIND", "BM_HTTP_PORT", "BM_HTTPS_BIND", "BM_HTTPS_PORT", "BETTER_AUTH_URL",
  "BM_EVIDENCE_HOST_PATH", "BM_BACKUP_HOST_PATH", "BM_RESTORE_HOST_PATH", "BACKUP_AGE_IDENTITY_HOST_PATH",
  "BM_MAIL_EGRESS_NETWORK"
];
const legacy052Required = currentRequired.filter((name) => name !== "BM_MAIL_EGRESS_NETWORK");
const legacy052Recovery = options.has("--recovery") &&
  env.BM_RELEASE_SHA === "6b321e3477aadf89f2b7b7727898f296a5a66fbd" &&
  env.BM_MIGRATION_HEAD === "052_v1_controlled_user_enrollment.sql";
const required = legacy052Recovery ? legacy052Required : currentRequired;
if (Object.keys(env).sort().join("\n") !== required.toSorted().join("\n")) throw new Error("Release record has missing or unexpected fields.");
if (env.BM_RELEASE_FORMAT !== "laila26-staging-release-v2" || !/^[0-9a-f]{40}$/u.test(env.BM_RELEASE_SHA)) throw new Error("Release identity is invalid.");
const candidateHead = sourceMigrationInventory().head;
const recoveryHeads = new Set([
  "052_v1_controlled_user_enrollment.sql",
  "053_v1_daily_operations_readiness.sql",
  "054_v1_transaction_lifecycle.sql",
  "055_v1_daily_operations_qa_remediation.sql",
  "057_v1_operations_admin_ux_qa_remediation.sql",
  "058_employee_operations_defaults_and_schedule_picker.sql",
  "059_personal_entries_capability_ux.sql",
  "060_schedule_override_coverage_ux.sql",
  "061_schedule_coverage_qa_remediation.sql",
  "064_weekly_workforce_privacy_remediation.sql",
  "067_bm021_ebt_shift_contributions.sql",
  "068_bm021_assignment_ebt_reads.sql",
  "069_bm022_lottery_cells.sql",
  // Preserve the previously supported recovery record; this does not expand
  // restore-verify.sh's reviewed historical-release allowlist.
  "072_mg05_capture_security_invalidation.sql",
  // Same-release record validation only. restore-verify.sh retains its separate
  // reviewed historical allowlist and rejects this candidate as historical.
  "075_bm019_pnc_reconciliation.sql", // Previous candidate remains readable; historical restore allowlist is unchanged.
  "076_bm024b_pos_sales_readback.sql",
  "077_bm025_dashboard_settings.sql",
  "084_bm026_notification_detail_current_day.sql", // Previous candidate record only; restore allowlist unchanged.
  "085_bm027_operational_reporting.sql", // Earlier BM027 local candidate; restore allowlist unchanged.
  "086_bm027_pnc_report_freshness.sql", // Earlier BM027 local candidate; restore allowlist unchanged.
  "087_bm027_report_actor_envelope.sql", // Earlier BM027 local candidate; restore allowlist unchanged.
  "088_bm027_support_payroll_fields.sql", // Previous candidate record only; historical restore approval is unchanged.
  "092_bm027_report_location_identity.sql", // Prior candidate record only; historical restore approval is unchanged.
  "093_pos_void_lock_compatibility.sql", // Prior candidate remains readable; historical restore approval is unchanged.
  "095_bounded_dashboard_period.sql", // Previous verified candidate record; no SQL downgrade is authorized.
  "096_bounded_permission_ancestry.sql", // Preserve the previous candidate record.
  "097_day_scoped_operation_heads.sql", // Previous candidate remains readable; no SQL downgrade.
  "098_bounded_report_notification_target.sql", // Retain the previous candidate for recovery.
  "099_scoped_support_schedule_reads.sql", // Previous candidate remains readable; no SQL downgrade is authorized.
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
  "164_pos_canvas_details.sql",
  "165_accountant_access.sql",
  "166_month_close.sql",
  "167_accountant_mail_details.sql",
  "168_station_fuel_model.sql",
  "169_fuel_delivery_invoices.sql",
  "170_accountant_pages.sql",
  "171_accountant_pay_cash_lottery.sql",
  "172_quickbooks.sql",
  "173_quickbooks_pause_and_payroll_privacy.sql",
  "174_pos_payout_privacy_mail_recheck_one_reopening.sql",
  "175_operational_report_uses_pos_day_reports.sql",
  "176_quickbooks_safe_sending.sql",
  "177_plain_accountant_mail_and_fuel_cost.sql",
  "178_pos_rescan_review_and_cost_photos.sql",
  "179_pos_accepted_waiting_and_old_cost_photos.sql",
  "180_my_work_and_pnc_sign.sql",
  "181_speed_money_out_and_unread.sql",
  "182_notices_done_filters_mark_all.sql",
  "183_accountant_changes_paging_and_delivery_status.sql",
  "184_pay_read_indexes.sql",
  "185_cash_retries_checked.sql",
  "186_same_name_people_by_id.sql",
  "187_invoice_form_during_reopen.sql",
  "188_delegated_invites_and_store_dates.sql",
  "189_closed_month_versions.sql",
  "190_pay_row_once.sql",
  "191_notice_details.sql",
  "192_notice_details_labels.sql",
  "193_void_notice_total.sql",
  "194_closed_month_copies.sql",
  "195_pay_once_and_schedule_from_next_period.sql",
  "196_pnc_reason_fits_the_difference.sql",
  "197_cash_retries_exact.sql",
  "198_overtime_by_monday_week.sql",
  "199_document_upload_once.sql",
  "200_notice_fixes.sql",
  "201_notice_event_revision.sql",
  "202_pay_policy_history.sql",
  "203_old_cost_photo_review.sql",
  "204_fuel_summary_read.sql",
  "205_month_copy_provenance.sql",
  "206_invite_state_and_change_log_noise.sql",
  "207_photo_access_one_rule.sql",
  "208_closed_month_pay_dependencies.sql",
  "209_keep_version_before_reopen.sql",
  "210_fuel_summary_carry_forward.sql",
  "211_pay_overtime_premium_shown.sql",
  "212_notice_before_since_own_lines.sql",
  "213_pnc_duty_grace_and_reason_inputs.sql",
  "214_document_finish_converges.sql",
  "215_cash_saved_receipts.sql",
  "216_closed_pay_every_writer.sql",
  "217_photo_sensitivity_every_profile.sql",
  "218_pnc_period_confirmed_and_reason_commit.sql",
  "219_legacy_pnc_notice_resolves.sql",
  "220_documents_modern_pos_photos.sql",
  "221_clock_out_instant_kept.sql",
  "222_advance_decision_replays.sql",
  "223_month_copy_stuck_retry.sql",
  "224_invitation_issuer_still_eligible.sql",
  "225_schedule_notice_opens_its_week.sql",
  "226_month_copy_later_profiles.sql",
  "227_closed_pay_known_actor.sql",
  "228_document_done_replay_checks_access.sql",
  "229_worker_ready_unresolved_jobs.sql",
  "230_pnc_notice_freshness_and_period_label.sql",
  "231_advance_decision_receipt.sql",
  "232_derived_copy_source_provenance.sql",
  "233_sales_history_first_date.sql",
  "234_request_traces_and_problem_reports.sql",
  "235_business_directory_and_selection.sql",
  "236_navigation_capabilities.sql",
  "237_form_drafts_and_submission_intents.sql",
  "238_location_setup_readiness.sql",
  "239_platform_health.sql",
  "240_one_outstanding_intent_per_scope.sql",
  "241_more_recoverable_forms.sql",
  "242_month_preclose_checklist.sql",
  "243_register_connections.sql",
  "244_hours_recoverable_forms.sql",
  "245_intent_where_author_worked.sql",
  candidateHead
]);
if (options.has("--recovery") ? !recoveryHeads.has(env.BM_MIGRATION_HEAD) && !isProgramMigrationHead(env.BM_MIGRATION_HEAD) : env.BM_MIGRATION_HEAD !== candidateHead) {
  throw new Error("Release migration head is invalid.");
}
for (const prefix of ["WEB", "WORKER", "OPS", "CADDY"]) {
  if (!/^sha256:[0-9a-f]{64}$/u.test(env[`BM_${prefix}_DIGEST`])) throw new Error(`${prefix} digest is invalid.`);
  if (!env[`BM_${prefix}_IMAGE`].endsWith(`@${env[`BM_${prefix}_DIGEST`]}`)) throw new Error(`${prefix} image is not bound to its digest.`);
}
if (!/^[0-9a-f]{64}$/u.test(env.BM_CADDYFILE_SHA256)) throw new Error("Caddyfile identity is invalid.");
if (!/^[a-z0-9][a-z0-9_-]{2,63}$/u.test(env.COMPOSE_PROJECT_NAME)) throw new Error("Compose project is invalid.");
if (!legacy052Recovery && !/^[a-z0-9][a-z0-9_.-]{2,127}$/u.test(env.BM_MAIL_EGRESS_NETWORK)) throw new Error("Mail egress network is invalid.");
if (env.BETTER_AUTH_URL !== `https://${env.STAGING_HOST}`) throw new Error("Release origin does not match its hostname.");
if (!/^(?:127\.0\.0\.1|0\.0\.0\.0)$/u.test(env.BM_HTTP_BIND) || env.BM_HTTP_BIND !== env.BM_HTTPS_BIND) throw new Error("Release bind addresses are invalid or contradictory.");
if (!/^[1-9][0-9]{0,4}$/u.test(env.BM_HTTP_PORT) || !/^[1-9][0-9]{0,4}$/u.test(env.BM_HTTPS_PORT) || Number(env.BM_HTTP_PORT) > 65535 || Number(env.BM_HTTPS_PORT) > 65535) throw new Error("Release ports are invalid.");
for (const name of ["BM_EVIDENCE_HOST_PATH", "BM_BACKUP_HOST_PATH", "BM_RESTORE_HOST_PATH", "BACKUP_AGE_IDENTITY_HOST_PATH", "BM_CADDYFILE"]) {
  if (!env[name].startsWith("/opt/laila26/") || posix.resolve(env[name]) !== env[name]) throw new Error(`${name} must be an absolute bounded path.`);
}
if (options.has("--verify-caddyfile")) {
  const actual = realpathSync(env.BM_CADDYFILE);
  if (actual !== env.BM_CADDYFILE) throw new Error("Caddyfile must not be a symlink.");
}
console.log(`Release record validated for ${env.BM_RELEASE_SHA}.`);

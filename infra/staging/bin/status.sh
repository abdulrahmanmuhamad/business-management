#!/usr/bin/env bash
# TEMPORARY read-only diagnosis (18 Nov 2026): why PNC receipts stay on "Reading the receipt". Not for merge.
set -Eeuo pipefail
export BM_RELEASE_FILE=/opt/laila26/releases/candidate-379d453966ff5f580f49e7511130885b362e1cb1.env
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)/common.sh"
require_files
echo "=== containers"
compose ps --format 'table {{.Service}}\t{{.State}}\t{{.Status}}'
echo "=== worker key and egress (no values printed)"
compose exec -T worker node -e '
const k=process.env.ANTHROPIC_API_KEY??"";const m=k.match(/^(sk-ant-[a-z]+[0-9]*-)/);console.log("key prefix:",m?m[1]:"?","inner whitespace:",/\s/.test(k.trim()),"quote chars:",/["\x27]/.test(k),"non key chars:",/[^A-Za-z0-9_-]/.test(k.trim()));console.log("ANTHROPIC_API_KEY set:",k.length>0,"looks like sk-ant:",/^sk-ant-/.test(k.trim().replace(/^["\x27]|["\x27]$/g,"")),"length:",k.length);
fetch("https://api.anthropic.com/v1/models",{signal:AbortSignal.timeout(8000)}).then(r=>console.log("api.anthropic.com reachable, HTTP",r.status)).catch(e=>console.log("api.anthropic.com NOT reachable:",e.cause?.code??e.name,e.message));
import("sharp").then(()=>console.log("sharp loads")).catch(e=>console.log("sharp FAILS:",e.message.slice(0,200)));
' || echo "worker exec failed"
echo "=== worker readiness"
compose exec -T worker node -e 'fetch("http://127.0.0.1:3001/ready").then(r=>r.text()).then(t=>console.log(t)).catch(e=>console.log("ready failed",e.message))' || true
echo "=== worker logs (last 400, PNC/errors)"
compose logs --no-color --since 30m worker 2>&1 | grep -iE "pnc|claude|error|fail|warn|step" | tail -30 || true
echo "poll_failed BM422 count in last 2000 lines: $(compose logs --no-color --since 30m worker 2>&1 | grep -c "poll_failed { code: 'BM422'" || true)"
echo "first BM422 in worker log: $(compose logs --no-color --timestamps worker 2>&1 | grep -m1 "BM422" | cut -c1-80 || true)"
echo "=== postgres errors (BM422, last 40 distinct statements)"
compose logs --no-color --since 30m postgres 2>&1 | grep -A3 -E "ERROR|BM422" | grep -E "ERROR|STATEMENT|CONTEXT" | sed -E 's/^[^|]*\| //; s/^[0-9-]+ [0-9:.]+ [A-Z]+ \[[0-9]+\] //' | sort | uniq -c | sort -rn | head -40 || true
compose exec -T postgres sh -c 'psql -U postgres -d "$POSTGRES_DB" -v ON_ERROR_STOP=1 -P pager=off' <<'SQL'
BEGIN READ ONLY;
\echo === locations calendar
SELECT left(l.id::text,8) loc, l.name, l.timezone, l.business_day_cutoff, l.version, to_char(l.updated_at,'MM-DD HH24:MI') updated FROM bm.locations l ORDER BY l.name;
\echo === void calendars
SELECT left(c.location_id::text,8) loc, c.next_date FROM bm.notification_calendars c ORDER BY 1;
\echo === business days around each calendar next_date
SELECT left(d.location_id::text,8) loc, d.business_date, d.starts_at AT TIME ZONE d.timezone_snapshot AS starts_local, d.ends_at AT TIME ZONE d.timezone_snapshot AS ends_local, d.business_day_cutoff_snapshot cutoff, d.location_configuration_version cfg
  FROM bm.business_days d JOIN bm.notification_calendars c ON c.tenant_id=d.tenant_id AND c.location_id=d.location_id
 WHERE d.business_date BETWEEN c.next_date - 3 AND c.next_date + 3 ORDER BY 1,2;
\echo === cutoff values in history per location
SELECT left(d.location_id::text,8) loc, d.business_day_cutoff_snapshot cutoff, min(d.business_date) first_day, max(d.business_date) last_day, count(*) FROM bm.business_days d GROUP BY 1,2 ORDER BY 1,3;
\echo === pnc receipts (last 10)
SELECT to_char(r.submitted_at AT TIME ZONE 'America/New_York','MM-DD HH24:MI:SS') AS submitted, r.state, r.problem, r.receipt_date, r.total_cents, r.report_number, left(r.candidate_id::text,8) AS cand
  FROM bm.pnc_receipts r ORDER BY r.submitted_at DESC LIMIT 10;
\echo === pnc jobs (last 10)
SELECT to_char(j.created_at AT TIME ZONE 'America/New_York','MM-DD HH24:MI:SS') AS created, j.status, j.attempt_count, j.max_attempts, j.last_error_code, left(coalesce(j.last_error_message,''),120) AS msg,
       to_char(j.available_at AT TIME ZONE 'America/New_York','MM-DD HH24:MI:SS') AS available, j.claimed_by_service, left((j.payload->>'candidate_id'),8) AS cand
  FROM bm.durable_jobs j WHERE j.consumer='pnc-foundation-worker' ORDER BY j.created_at DESC LIMIT 10;
\echo === attempts of those jobs
SELECT left(a.job_id::text,8) AS job, a.attempt_number, a.outcome, a.error_code, left(coalesce(a.error_message,''),120) AS msg, to_char(a.claimed_at AT TIME ZONE 'America/New_York','MM-DD HH24:MI:SS') AS claimed
  FROM bm.job_attempts a WHERE a.job_id IN (SELECT id FROM bm.durable_jobs WHERE consumer='pnc-foundation-worker' ORDER BY created_at DESC LIMIT 5) ORDER BY a.claimed_at;
\echo === candidate revisions of the last 5 receipts
SELECT left(v.candidate_id::text,8) AS cand, v.version, v.status, v.processor_kind, v.parser_version, array_to_string(v.validation_reasons,',') AS reasons,
       v.fields->>'machine_identifier' AS site, v.fields->>'starts_at' AS starts, v.fields->>'ends_at' AS ends, v.fields->'total'->>'minor_units' AS total
  FROM bm.pnc_candidate_revisions v WHERE v.candidate_id IN (SELECT candidate_id FROM bm.pnc_receipts ORDER BY submitted_at DESC LIMIT 5) ORDER BY v.candidate_id, v.version;
\echo === extractions of the last 5 receipts (engine only)
SELECT left(x.candidate_id::text,8) AS cand, x.extraction->'provenance'->>'engine' AS engine, x.extraction->'provenance'->>'engine_version' AS model, array_to_string(ARRAY(SELECT jsonb_array_elements_text(x.extraction->'reasons')),',') AS reasons
  FROM bm.pnc_image_extractions x WHERE x.candidate_id IN (SELECT candidate_id FROM bm.pnc_receipts ORDER BY submitted_at DESC LIMIT 5);
\echo === other queues waiting (stuck work blocks the loop?)
SELECT consumer, status, count(*) FROM bm.durable_jobs WHERE status IN ('pending','retryable','running') GROUP BY 1,2 ORDER BY 3 DESC LIMIT 15;
ROLLBACK;
SQL
echo "Diagnosis done."
echo "Diagnosis done."

# LIC-01 staging repair and provider rehearsal

Owner scope: fix remaining staging checks; verify license upload, Haiku extraction
and email/app reminders end to end; stop before SMS or any new feature.

## Verified intake

- PR309 merged at `641f15ad82536066029068bc23a31b73aadd4683`.
- PR301 merged at `2224c45804ff7c0771abb5e913bf0bcdd1572d31`.
- Merged-source full quality run48275610041 succeeded; 412 browser cases passed,
  two skipped, including both license cases. Synthetic reader results do not prove
  live Haiku extraction.
- Staging receive48282544610, build48282610000, preflight48283298648,
  backup48283659277 and deploy48283940123 succeeded on the merged source.
- Health48284284911 passed HTTPS/web/worker/PostgreSQL/migration checks, then
  failed126 because status executed a 0644 recovery script directly.
- Recovery-status48284426801 failed2 because the installed helper lacks that verb.
  These failed workflows are retained as failures.

## Repair

Status invokes the existing report through Bash and propagates its exit status.
The recovery-status workflow uses the installed helper's supported status command,
which runs the candidate's recovery inventory. No privileged helper replacement
or new SSH/sudo capability is needed.

Inspection also found staging license email could never drain: the worker used
the disabled operational-notice transport and gate. A separately configured
license email transport and processing/health gate now use the existing Resend
credentials. The reviewed staging profile enables this existing LIC-01 channel
for each license's explicitly selected, currently authorized recipients. General
notice dispatch stays disabled. In-app scheduling, permission checks, exact
provider idempotency, reauthorization and delivery uncertainty remain unchanged.

No API or schema changes; migrations001–259 retain their bytes. Rollback retains
the same259 schema, license originals/history and existing delivery receipts. A
previous application release must still pass normal compatible rollback checks.

## Local evidence

Pinned Node24.21.0/pnpm12.3.4; frozen install and worker dependency build passed.

- The archived-status/workflow regression executed against original main failed
  three of four cases, including the actual126 permission error and unsupported
  helper dispatch. The repaired source passed four of four.
- Seven focused Vitest files passed106/106: worker configuration, actual runtime
  dispatch gating, license reader/work, deployment/remediation and host safety.
  The first attempt had one incorrect diagnostic assertion (105 passed); corrected
  to assert the earlier existing capture refusal, without changing that protection.
- Complete Node recovery suite passed67/67 after dependency installation/build.
  The earlier uninstalled run passed59 and failed one file at missing pg import;
  it is not counted as a pass.
- Scoped ESLint, worker TypeScript build and whitespace checks passed.

## Remaining acceptance

Current-source Lead/QA acceptance, full hosted quality checks, merged-source gate,
exact staging receive/build/preflight/deploy/health and recovery-status are pending.
No new staging/provider result is claimed by the local checks above.

The provider rehearsal needs the owner's normal staging sign-in. Use one clearly
named synthetic license, a synthetic issued-permit original, and only the owner's
test recipient. Verify original readback, actual Haiku suggestions before human
confirmation, unchanged user-entered renewal approach, one near-future reminder,
the actual in-app notice, license email receipt status and provider/recipient
delivery evidence. Do not send reminders to real customers or change historical
financial data. Record failed attempts and exact release/time/references without
credentials or private documents in Git. Real provider acceptance is distinct
from recipient delivery/read. SMS and unrelated features remain paused.

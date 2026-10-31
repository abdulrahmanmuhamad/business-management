# Frontend release preparation — 2026-10-30

Task: FRONTEND-RELEASE-20261030. **Not approved for merge or production.**
This record supplements the ignored release packet in the original review
worktree. Final candidate and command receipts are bound there after validation;
this document does not declare BM-028, BM-029 or BM-030 complete.

## Baseline and failure attribution

The clean starting release was `68b747cbcd47222b582688020e4a93cb53f63d4f`,
on `codex/frontend-release-20261030` in the isolated release worktree. The original
review checkout remains `5781efb9a33f63cb8065f3cea890897a45f51ec1`.
The baseline receipt checked 1,061 source files with no differences. Its complete
browser run reported 282 passed / 28 failed, one worker and zero retries.
Numbers below refer to that run's numbered failure list, not later diagnostic runs.

| Group | Baseline failure numbers | Classification | Demonstrated cause and repair |
|---|---|---|---|
| Assignment-only partner routing | 8–11 (4) | Application regression | Authorized access-setup returns 200 and exact assignment capability, but FE04 treats every partner as a full owner workspace and selects the modules section. The retained location-assignment UI never loads. Use that existing scoped UI for partners without membership-management authority; do not grant membership authority. Positive representatives pass after repair. A later full run exposed a second race: the scoped partner still initiated forbidden support discovery, whose 404 cleared otherwise authorized assignment state. Full Administration discovery now uses the same workspace authority gate; both widths assert that no business-wide discovery request is sent. |
| Approved UI / test-driver mismatch | 1–7, 12–13, 20–28 (18) | Fixture/authentication/environment failure: stale browser driver, **not failed authentication** | Failure snapshots show authenticated owner/partner pages with the new Overview and Administration sections. Drivers await removed managed-summary endpoints, old welcome/administration headings/cards, flat membership/preset controls, or inputs inside closed disclosures. Follow People/Manage access, the invitation wizard, explicit Support/Entities/Locations sections and the PNC disclosure. Keep persisted versions, exact request bodies, negative authority, no-overflow and privacy assertions. Scope the legacy source-card rendering check to an authorized READ_ONLY support view while owner commands still create/change the exact zero/missing/disabled source. Shell viewport checks resize one loaded page rather than repeatedly burning the monthly read budget. |
| Stale preview origins | 15–18 (4) | Fixture/authentication/environment failure | Traces show Origin `localhost:3106` or `localhost:3104` on requests to `localhost:3100`; server correctly returns 403. Match the runner origin. Keep all 200/429/revocation/race assertions and server origin enforcement. |
| Desktop weekly-summary size | 14 (1) | Application regression | At 1280px the actual weekly summary is 231.609375px, exceeding the existing <230px requirement. Reduce day-cell padding; preserve information, responsive navigation and the unchanged assertion. |
| Shared worker negative-operation contamination | 19 (1) | Cascading failure from earlier negative operation events | Trace response is database ready, processing unavailable, `lastFailure: quarantined`. Same test passes alone. Worker intentionally retains failures until successful processing. Test clean-worker readiness with a child worker on the runner's separate disposable database and ephemeral port; retain strict ready/lastFailure-null assertions and stop the child in finally. Do not clear shared quarantine, suppress failures or change runtime readiness. |

All 28 baseline failures are accounted for. No unsupported claim that one test
failure equals one defect, or that all failures were caused by authentication.
Raw baseline errors, page snapshots and traces remain under ignored evidence.
Diagnostic failures introduced while adapting drivers are retained too, including
an option-label encoding issue and select-label matching; they are not silently
substituted for the baseline result. No retries, skips or arbitrary timeout increases are part of these repairs.
The real 30-read/minute policy means a 31-day month requires two windows. The
headerless429 journey needs one intentional-denial window plus those two read
windows. Its test/network-wait bounds are derived from that unchanged policy;
ordinary visibility/assertion deadlines and the server limit remain unchanged. Expanded repair typechecking also exposes
and corrects previously unchecked fixture types.

## Additional causes established by the first repaired full run

The next full attempt at clean `87949983f80c34bae8d5d6732ac09e567f5608cd`
reported **284 passed / 26 failed**. Its immutable source manifest, entire log and
all failures are retained separately; it is not a green result. The optimized
web build in that attempt preceded the following repairs.

| Failures in that attempt | Established cause | Smallest repair / evidence |
|---|---|---|
| 3 (1) | Application regression: unauthorized support discovery races with valid assignment loading | Gate full Administration reads with actual owner-workspace authority. Trace has access-setup200 and support-discovery404; both positive partner widths now require zero discovery requests. |
| 9 (1) | Application regression: manual headerless429 recovery just before the old client budget deadline can admit a thirty-first read in one server window | Anchor the local successful-response window after denial. A deterministic boundary unit fails before and passes after; no retry, server-limit or financial change. |
| 1–2,4,8,10–12 (7) | Fixture/driver/environment: extra thirty-first API read; exact UTC location versus all-location New York fallback date; current-month31-day work treated as one window | Reuse the real captured restaurant dashboard response, retain noncurrent historical safe-drop data, use the displayed scope's date, register response observers before actions, and derive real window bounds from the existing policy. The Owner visual shell uses its default all-location scope. Assertions still require exact source counts, no429 on recovery, persisted history, stale-context rejection and full scopes. |
| 5–7,13–26 (17) | Cascades from retained integration calendar fixtures blocking the shared worker | PostgreSQL identifies `notification_schedule_void` / `operations_business_day_for_date` BM422. Retained `Synthetic DST` snapshots use New York04:00 while the fixture explicitly changes current settings to UTC00:00; UTC midnight makes the adjacent-day conflict eligible. The worker backs off and unrelated evidence/reconciliation/report jobs remain pending or quarantine. Preserve that DB/log/CSV as evidence. Start browser fixtures in a fresh guarded disposable DB, separate from integrations and outage tests, and remove only runner-owned DBs after child shutdown. |

The environment repair belongs in `scripts/test-e2e.mjs`, so future `pnpm check`
runs do not depend on manually cleaning integration data. It reuses the existing
ownership-checked database lifecycle and changes no schema/roles/migrations.
The local diagnostic database and every preview database remain untouched by
that cleanup. A fresh browser run does not establish production worker resilience
to calendar conflicts; that populated upgrade/operational behavior remains part
of the outstanding Foundation/QA rehearsal. There is no demonstrated production
incident or authorization to change the deployed worker here.

Final command results, exact source/build manifest and preview restoration are
bound in the ignored `browser-repair-final-receipt.json`. Diagnostic cases which
fail while establishing a cause remain in the command ledger. Baseline28 and the
later26 are separate observations, not54 independent defects.

## Outstanding release-evidence checklist

Requirements: [ticket gates](../m0/06_TICKETS.md),
[acceptance and performance contract](../m0/07_ACCEPTANCE.md),
[source inputs](../m0/08_SCHEDULE_AND_BLOCKERS.md),
[deployment/recovery runbook](../runbooks/staging-deployment.md), and
[CI/release boundaries](../runbooks/ci-and-release.md).

### Production upgrade compatibility — open

- [x] Recovery Console identifies deploy / laila26-staging on Droplet604094115.
  Caddy supplies staging.laila26.com, routes to web:3000; HTTPS ready returned
  web/database ready using normal certificate validation. Web and worker image
  revision labels both identify `90166d26b77a97f690fb127a16ed783bc26eff5c`.
  Full running image IDs and private/database mount paths are captured in the
  ignored `recovery-console-20261030` evidence. This is inspected runtime evidence,
  not a reproducible-build attestation or confirmation employees use that URL.
- [x] Actual `bm_migrations.applied`: 58 rows, head
  `058_employee_operations_defaults_and_schedule_picker.sql`. A boolean SQL
  cross-check corrects the initial small-font 50/050 reading.
- [x] All 58 migration Git blobs at the live revision label match the prepared
  candidate. Existing 094 populated-migration preservation/failure/replay tests
  and strict packaging/head checks have local receipts. All 94 migration files
  remain unchanged by this browser repair.
- [ ] Read and compare the actual live ledger's full names/checksums against the
  immutable source; verify effective least-privilege runtime/migrator/observer
  roles. Source-blob equality alone does not prove ledger parity.
- [ ] Restore an authorized, coordinated snapshot into a separate environment,
  rehearse **059 through 094 in order**, and compare records, revisions,
  cancellations, payroll privacy, exact values, objects and source provenance.
  The isolated 094 test does not prove this full production upgrade.
- [ ] Rehearse migration/start/smoke failure and retain a compatible remediation
  package. The deployment failure trap may attempt an old application restore;
  prove compatibility with head094 before relying on it. Manual rollback requires
  equal heads. No SQL downgrade, reset or old-head app rollback is authorized.
- [ ] Record exact image digests, supported configuration, actual HTTPS/RP origin,
  production passkey/OTP smoke and measured maintenance duration. Confirm whether
  this BM_ENV=staging installation is the employee production target. No external
  OTP or notification send was performed for this task.

### Coordinated database/private-file backup and restore — BM-029 open

- [x] Existing tooling quiesces writers across DB/private-file snapshots, encrypts
  `database.dump.age`, `private-evidence.tar.gz.age` and `manifest.json.age`, and
  verifies checksums/object reconciliation in a disposable restore. See runbook
  sections Backup/retention and Failure/rollback, plus infra/staging/ops scripts.
- [x] Those three encrypted artifact names exist on the inspected server under
  `/opt/laila26/backups`. Latest directory shown was October1. Dashboard weekly
  Droplet backups were enabled; that is separate provider metadata.
- [ ] Prove a **fresh** common recoverable point, manifest/archive checksums,
  actual writer quiescence, restricted file access and authoritative object-key,
  size and SHA reconciliation. File names/directories are not successful backups.
- [ ] Verify off-host copy, retrieval/versioning/access and offline decryption
  identity reference. Do not print the recovery key or secret environment files.
- [ ] Run a separate-environment DB+original-object restore and record measured
  **RPO <=15 minutes / RTO <=4 hours**, data/object consistency and cleanup. No
  such measured production recovery receipt exists here. Staging 24h/8h targets
  and weekly provider snapshots do not satisfy the production contract.
- [ ] Inventory the real scheduler and successful recent runs. The system timer
  inspection found only dpkg-db-backup among backup matches, not an application
  timer; other schedulers were not excluded. Do not infer complete absence.
- [ ] Demonstrate health/queue/backup/TLS/storage alerts, owner-approved retention
  and off-host recovery, three-year active-to-archive plus longer record-type
  policies/legal holds, and operator recovery training. Deletion prerequisites
  and owner approvals in the retention runbook remain mandatory.

### Packaged Linux web / worker / OCR startup — open

- [x] Normal optimized production build and Windows standalone health/readiness,
  sign-in, JavaScript, report fonts and capture-endpoint404 receipts exist for
  the earlier combined candidate. Its initial 10-second startup timeout is also
  retained; later success did not establish that initial cause.
- [x] Frozen frontend source/type checks and real PostgreSQL unit/integration/
  browser evidence exist; they are not packaged-Linux proof.
- [x] [BM-018](BM-018.md) records supplied portrait closing-receipt acceptance,
  owner-confirmed Site Names (including BELC2), independent review and retained
  initial-versus-corrected values. Do not reopen those resolved character questions
  or claim no genuine samples exist. Real location/single-safe mappings remain
  separate. Broader unsupported formats are not claimed accepted.
- [x] [BM-019](BM-019.md) records prior exact aggregate/keyset QA and a complete
  gate at its older source, including 135 browsers and 847 integrations. Its last
  handoff still calls for independent focused R1 QA; it is not this release's
  production acceptance or a substitute for exact-candidate evidence.
- [ ] Build and run immutable Linux web, worker and ops images at the final SHA.
  Verify read-only filesystem, non-root privileges, tmpfs/mounts, liveness/readiness,
  strict ledger, fonts/exports and test-only endpoint exclusion. Docker Linux
  daemon inspection currently fails because dockerDesktopLinuxEngine is absent.
- [ ] In the packaged worker, prove pinned Python3.12.14/OCR packages/models,
  model-path availability, startup/warmup, network-disabled extraction and original
  provenance on the approved genuine samples; record exact fields, failures and
  review handling. Native synthetic OCR/browser success is narrower evidence.

### BM-028 QA, BM-029 operations, BM-030 owner go/no-go — open

- [ ] Bind green required checks and complete browser result to the final source;
  obtain independent Lead/QA review of AT-01–32, MX-01–04 and applicable amendments.
  Do not claim the entire current codebase passes `pnpm check` from isolated
  browser/unit success or old receipts. Full gate receipts list exact boundaries.
- [ ] Establish `pnpm test:load` wrapper and run the specified **local synthetic**
  benchmark: 100 users, seven locations, two unrelated tenants, 90 business days,
  100,000 revisions, 1,000 evidence records, 100 queued reports; 5-minute warmup,
  20-minute measurement, 20 req/s, 70/20/10 read/command/status-export mix.
  Report machine/runtime/data/concurrency and p50/p95/p99; API p95 read<=500ms,
  commit<=800ms, p99<=2s, <1% unexpected5xx, zero duplicate effects/disclosures.
  Record mobile p95<=3s on the documented profile; job start<=30s, PNC<=120s and
  export<=60s p95 separately. No measured load receipt is supplied here.
- [ ] Establish `pnpm test:restore` wrapper / Foundation-coordinated harness and
  complete the measured recovery, alerts, retention and operator proof above.
  Those package commands are specified ticket requirements, not existing scripts
  in package.json or evidence that the work ran.
- [ ] Owner supplies/approves **all seven** real LLC/location identities and
  financially separate restaurant/gas mappings; location-specific verified printed
  Site Name/single-safe IDs; responsible shifts, POS formats, schedules, rates,
  paydays, tanks/grades and enabled modules. Do not infer mappings from sample codes.
- [ ] Record owner walkthrough/training and per-site acceptance against B-01–07,
  AT-17/31/32 and MX-01 on the actual accepted candidate in the seven-location
  go/no-go record. No such completed record is present. Keep explicit open gates.
- [ ] Confirm employee-facing domain/environment, approved maintenance window,
  backup/off-host/retention choices and any intended notification-recipient/opt-in/
  backlog activation plan. Existing external notifications remain disabled.
- [ ] Obtain separate explicit human production-release approval **after** review
  and acceptance. No push, merge, production migration or deployment in this task.

No schema, API, event or financial calculation is changed by the browser repairs.
Rollback of these repairs is application/test source only; the broader release's
058-to094 migration compatibility and recovery gates remain mandatory.

# MG-05 PNC Foundation prerequisite

Date: 2026-10-14. **Engineering complete; exact repository gate PASS.** The
authorized local commit includes the inventory below. Independent focused MG-05
QA follows. This is synthetic Foundation acceptance evidence, not genuine BM-018
adapter acceptance, BM-019 reconciliation, Part One approval, merge or release.

## Boundary and preservation

Only D:\bm018-pnc-ingestion on existing branch codex/bm018-pnc-ingestion was used.
Parent/base: d3a5bc895bbb6e207956a5acb5bb5c3dd5019e72. No subagents, worktree
reset/recreation, push, PR, merge, deployment, external account changes or new ticket.
The nine existing tracked D-41 documents and existing untracked BM-018 assessment
were preserved byte-for-byte throughout this continuation. They are included
with the authorized Foundation local commit. The
BM-018 assessment is a historical blocked record; it was not rewritten.

Read README, root AGENTS.md, canonical scope, permission/decision/contract records,
BM-018 assessment and prior Foundation record. No nested AGENTS.md exists.
Migration 001–069 raw bytes and approved Git blobs were independently verified
against the existing protected hash manifest. No approved migration was rewritten.

## Completed capabilities

Migration 070 adds six forced-RLS tenant-scoped tables: pnc_source_revisions,
pnc_candidates, pnc_candidate_revisions, pnc_windows, pnc_reports and pnc_report_heads.
Source approvals, original candidate/evidence identity, revisions, reporting
interval/configuration snapshots and reports are immutable. Only the separate
current-head pointer moves on replacement. Required scoped unique indexes cover
bounded discovery. Money is canonical integer text bounded by signed bigint;
PNC intervals use the independent location policy and existing local/DST resolver.

Public application capabilities and TypeScript adapters:

| Capability | Adapter / purpose |
|---|---|
| pnc_configure | configurePncSource: authenticated source mapping approval and expected revision |
| pnc_capture | capturePncCandidate: exact clean evidence version/checksum and responsible assignment or approval override; transactional durable enqueue |
| pnc_resolve_candidate | resolvePncCandidate: private authorized human field correction and deterministic validation/Needs Attention |
| pnc_post_report | postPncReport: separate approved posting and optimistic current-head replacement; no comparison |
| pnc_discover | discoverPnc: bounded scoped snapshot discovery/details/history; continuation fence binds tenant, reader, location, collection, record and current authority |
| pnc_operation_status / pnc_candidate_operation | getPncOperationStatus: private closed OperationStatus projection over existing durable job and consumer receipt |

Only bm_app can call those seven entry points. Only bm_worker can call
pnc_claim_next_job and pnc_settle_job. All remaining helpers are private.
Sixteen PNC functions have bm_queue_executor ownership and pg_catalog search paths;
PUBLIC and runtime direct-table access are denied. No privilege is weakened on
the existing application-only schedule session resolver.

### Worker/status boundary

Capture atomically writes the original candidate, its reference-only captured
event, one existing durable_jobs row and one job_enqueue_receipts row. The job
has a fixed Foundation type/handler/consumer, candidate-bound dedup key and exact
tenant/location/evidence version. Its private bounded payload stores the original
authenticated capture session/support/action; document fields never supply
authority. Evidence-bound duplicate captures do not enqueue again.

Claim and settlement reuse durable_jobs, job_attempts and consumer_effects, with
authenticated database worker principal, bounded leases/attempts, row locks,
optimistic versions and atomic effect-plus-receipt completion. Expired attempts
are retained and reclaimed; exhausted work quarantines. Old/forged leases cannot
settle. A post-COMMIT lost acknowledgement reads the same receipt and cannot
repeat a candidate revision, report, audit, outbox event or handoff.

Settlement rechecks the stored capture session, active user/membership/support,
current locked Operations permission graph, tenant/location, exact clean evidence
version and original checksum. Unavailable authority records only a safe technical
job failure; it writes no business revision/audit/outbox/report. Service processing
uses the actual authenticated principal in audit/attempt records. The canonical
service UUID is an explicitly inferred internal origin namespace derived from
that principal, not a fabricated login or impersonated owner.

The only positive processing adapter in this Foundation slice is explicitly
synthetic_attention. It preserves unresolved fields, adds a service-attributed
Needs Attention revision labelled synthetic-foundation-handoff-v1, and returns a
bounded candidate reference. It cannot extract fields or post a report. Human
resolution is separate and may make that candidate validated. Status is queued
for pending/retryable, running for a claimed attempt, failed for quarantine,
needs_attention for a completed unresolved synthetic handoff, and succeeded only
for a completed handoff whose current authorized candidate is validated/posted.

No genuine extraction adapter is registered. The actual worker runtime calls
processOnePncFoundationJob and settles absent processing as ADAPTER_NOT_CONFIGURED
with failed status and null result. An absent PNC handler never reports PNC processing success.
Closed outcomes include a typed transient failure for bounded retry; provider
messages, amounts, source text and arbitrary errors are not accepted as outcomes.
Status requires current result-view authority and the original actor or permitted
management/support scope; foreign, unknown and expired contexts fail generically.

### Selector-free Safe Drops

The employee creation/correction forms have no PNC machine selector or machine
discovery request. SafeDropCreate and SafeDropCorrection permit an omitted/null
identity; canonical and generated schemas/examples are synchronized. Legacy
explicit identities remain checked assertions. Output/history attribution is
unchanged.

CREATE OR REPLACE definitions in additive 070 preserve the established create and
correction authority, immutable revisions, idempotency and optimistic conflict
architecture from 058/054. PNC creation and category/time changes resolve exactly
one location-scoped safe effective at occurrence. Zero/multiple rows fail BM422
before any transaction effects commit; no first-row choice, machine creation,
merge or historical backfill occurs. Forged same/cross-location references reject.
Reg Safe and Liquid Cash require null PNC attribution and remain separate totals.

An unchanged PNC historical occurrence retains its stored identity during an
eligible correction, including when new configuration is ambiguous. Existing
personal correction paths and original author/server-save deadline remain.
Assignment-based Operations defaults remain schedule-independent; there is no
schedule check added to Safe Drop commands or UI. The browser proof extends the
existing employee My Entries case to PNC, preserving Reg Safe coverage, inactive
assignment correction, stale-version recovery and desktop/mobile execution.

## Schema, API and events

New internal captured/source/synthetic-handoff actions and the existing frozen
candidate.validated.v1, candidate.attention.v1 and pnc.report.posted.v1 shapes carry
references only. Report posting emits immutable window/report/coverage references;
affected business-day arrays remain empty because a PNC window is not a business
date. No cash, POS, EBT, Lottery, Fuel, payroll or reconciliation posting is added.
No PNC HTTP ingestion route, extraction dashboard or BM-019 consumer is added;
BM-018 receives the Foundation database/adapter boundary.

Requirements: P1-03/07/09/10/11/19/21, D-41, AM-04–06, INV-01–07 and relevant
AT-08/11/14–16/27/28/31 Foundation behavior. AT-17 genuine format/oracle acceptance
and BM-019 matching remain deferred. Internal multi-machine discovery/history
remains; employee multi-machine selection and aggregation are deferred by D-41.

## Validation and initial failures

Required exact command: $env:VITEST_MAX_WORKERS='1'; corepack pnpm check.
This is supported Vitest worker configuration for this host, not a timeout,
retry, skip or assertion change. The exact root command executes environment,
lint, typecheck, contract validation, all unit/integration tests, build and browser
tests sequentially. No separately executed suite is represented as root success.

Exact final command completed with exit 0; final counts and cleanup are below.
Focused continuation command:
corepack pnpm exec vitest run --config vitest.integration.config.ts
tests/integration/pnc-foundation.test.ts tests/integration/pnc-migration.test.ts
--no-file-parallelism: **18/18 passed, 2 files, zero skips**, latest 25.66 seconds.
It covers retry, crash-before-settlement, post-COMMIT repeated acknowledgement,
forged leases, private status, expired authority, explicit synthetic provenance,
absent-adapter failure, selector-free create/correct, missing/ambiguous config,
forgery/denied-command zero effects, historical attribution and no operational
posting effects. It also re-executes populated 069→070 upgrade, full-DDL fault
rollback, ACL/RLS and natural first/later plans over 33,000 synthetic identities.
The suite completes its synthetic pending queue work before E2E worker startup.

Previous session's initial failures are retained separately:

- Initial focused fixture setup failed RLS/immutable-row locking, a qualified SQL
  argument and JSON operator precedence; actual skipped counts were fixture-hook
  fallout, never intentionally skipped cases. Disposable cleanup namespace and
  current-candidate release-record expectations were repaired within scope.
- Two exact root checks ran and failed at unit: 664 pass/2 fail, then 665 pass/1
  fail of 666 tests/55 files. The remaining mock deployment/backup five-second
  deadline passed under supported single-worker execution: 666/666. Assertions
  and deadlines were unchanged. Integration/build/E2E were not reached by those
  root attempts.
- A separate integration run incorrectly overlapped E2E on the same database;
  four queue/evidence failures were observed and it was interrupted (exit 1,
  no full counts). This invalid isolation run is not a gate. Separate E2E passed
  123 tests, retries 0, Chrome 155.0.8059.79, but did not prove selector-free flow.
- A subsequent clean serial integration run had 779 pass/1 fail of 780 tests/54
  files (907.67 seconds). Only the 33,000-row plan fixture exceeded its existing
  five-second read deadline. Setup was batched in 1,000-row chunks without reducing
  volume or increasing a timeout. Required scoped unique indexes became covering
  indexes, eliminating redundant planner choices. Final prior focused result was
  13/13, not a final root gate. Separate build/static checks passed.

Continuation initial failures, all retained in ignored logs:

- New draft SQL assembly incorrectly escaped dollar delimiters/regex endings;
  migration transaction rolled back exactly to 069. Fixed generated assembly,
  then normal db:migrate:test applied 070 successfully. A failed shell expression
  did not run its intended edit; corrected via a saved script.
- Focused v1: 2 failures/11 hook skips because migration did not install.
  v2: 11 pass/2 fail due to expected ACL inventory changing from 12 to 16.
  v3: 13 pass/4 fail exposed application-only session resolver, dependent claim
  leftovers and history projection naming. v4: 15 pass/2 fail exposed service
  audit attribution and history field naming. v5: 16 pass/1 fail exposed a missing
  null error_code in repeated acknowledgement. These were implementation/fixture
  repairs; no assertion, timeout, test retry or required case was weakened.
  v6/v7/v8/v9 each passed 17/17 after the applicable focused repairs/extensions.
- Continuation root check v1 executed and failed at contracts: the old null PNC
  identity negative example contradicted D-41. Replaced it with the authorized
  selector-free positive behavior and added omitted-identity positive/malformed
  explicit-identity negative examples. Existing non-PNC attribution negatives
  remain. No unit/integration/build/E2E was reached by this failed root attempt.


- Continuation root check v2 passed all static gates and 666/666 unit tests,
  then executed integration: **782 passed / 2 failed / 784 tests / 54 files**,
  924.17 seconds, zero declared skips. Build and E2E were not reached by that
  root attempt. One failure was the exact global worker-function inventory,
  now extended only for pnc_claim_next_job and pnc_settle_job with all previous
  zero-table-ACL/definer/signature checks retained. The other was a legacy plan
  fixture creating new employee drops under multiple eligible machines. Its
  historical B attribution now uses the existing privileged successor fixture;
  every original volume, totals, row-isolation and natural-index assertion remains.
  The focused repair command over evidence-queue.test.ts and
  mg04-operations-foundation.test.ts passed **85/85 tests / 2 files**, 24.44 seconds.
- corepack pnpm build passed before browser diagnostics. The first four-file
  browser diagnostic did not collect cases because a duplicated test variable
  caused a syntax error. The second collected **1 passed / 3 failed / 4 tests**
  (21.9 seconds), all failures from privileged fixture code incorrectly assuming
  bm_app on an inspection login. Added a transaction-scoped inspection fixture
  helper without granting any role/privilege. No assertions/timeouts/retries were
  weakened. The third diagnostic passed **4/4 (42.2 seconds), zero skips/retries**,
  including employee PNC create/correct at 390px and private PNC stale-conflict
  recovery followed by a successful own-entry correction at 390px.
- Completed event routing: source/report reference events do not enqueue the
  generic test-only foundation-worker consumer. Authenticated capture atomically
  enqueues its dedicated PNC durable job/receipt. Business reference events remain
  immutable for later explicitly registered consumers; no unregistered/no-op
  handler is presented as a successful PNC business handoff. Focused v9 reran real
  populated upgrade/fault rollback/security and all 17 Foundation cases on this
  migration after resetting only the task-owned synthetic test database.
- Continuation root check v3 passed static checks and 666/666 unit tests, then was
  deliberately interrupted during integration (exit 1, no full integration
  counts) to complete a review-found settlement clock-expiry boundary. No test
  failure was observed in that interrupted run; it is not a completed gate.
  Its task-owned test processes were checked absent before database changes.
  Added a final success-authority check: expiry rolls back effects, receipt and
  settlement together, preserving the lease for safe recovery. A tenant-bound
  temporary audit trigger delays the real effect path across a 0.2-second session
  expiry; the real PostgreSQL test proves zero business/receipt effects, subsequent
  lease recovery and safe failed status. The trigger/function are dropped in
  finally. No production timeout, retry or assertion is changed. Focused v10 on
  the final SQL passed **18/18 / 2 files / zero skips (25.93 seconds)**. Exact
  root check v4 was then interrupted during integration to finish atomic safe
  resolution: counting and attribution now share one bounded two-row snapshot,
  so ambiguity never falls through to a separately selected arbitrary row. The
  v4 interruption is not an executed test failure and has no full integration
  counts; task-owned runners were checked absent before the isolated test reset.
  Focused v11 passed **18/18 / 2 files / zero skips (25.66 seconds)** on the final
  SQL. Exact root check v5 is the final gate attempt, not a composition of these
  focused runs. No assertions, timeouts, retries or required cases were weakened.

## Configuration, rollback and next task

Tests use only this task's PostgreSQL 18.6 native loopback infrastructure, synthetic
roles/data/evidence and pinned Node 24.21.0/pnpm 12.3.4. No production/third-party
security testing or genuine provider account is involved. The previously stopped
task cluster was initialized through the approved development runbook; Git state
was preserved. Dependencies, synthetic .env, local binaries and cache are ignored.

Applying 070 requires explicit stable safe configuration, independent reporting
policy and approved mapping evidence. It creates no owner machine and guesses no
real mapping. Candidate head/release guards advance to 070; the historical restore
allowlist is unchanged. Same-release validation is not a historical restore drill.
Rollback after a future installation means disable capabilities/processing and
forward-fix while retaining originals/revisions; never downgrade/delete history.

Genuine sample manifest remains 0 originals, 0 verified real safe/source mappings
and 0 independent oracles. Synthetic Foundation engineering approval does not
require genuine samples. B-01/B-02 still require them for BM-018 genuine extraction,
missing-identifier source mapping, supported-format validation and independent
interval/timezone/currency/total/coverage expectations. No genuine OCR/provider
acceptance, matched comparison, BM-019 calculation or Part One approval is claimed.

Inferred defaults for independent QA: one approved source revision stream per
location; mapping evidence plus explicit approval note; private approve-authorized
human resolution; 15-minute Foundation continuation lifetime (opaque signed HTTP
encoding belongs to BM-018); service-origin UUID namespace; absent adapter is a
terminal safe failure rather than endless retries. Configuration changes surface
Needs Attention/conflict instead of silently reinterpreting immutable captures.

Next dependency-ready task is independent focused MG-05 QA, then BM-018 consumption
and genuine adapter acceptance when B-01/B-02 inputs exist. Do not start it here.

## Exact changed-file inventory and migration hashes

The local commit inventory includes the ten preserved owner files plus all
Foundation source/tests/contract/head-guard/acceptance changes below. The final
commit SHA and parent will be reported in the handoff; this document cannot embed
its own commit hash. No pins/root dependencies or migrations 001–069 changed.

- `apps/web/app/operations/operations-client.tsx`
- `apps/worker/src/runtime.ts`
- `docs/01_SCOPE_AND_RULES.md`
- `docs/acceptance/BM-018.md`
- `docs/acceptance/MG-05-PNC-Foundation.md`
- `docs/m0/01_REQUIREMENTS.md`
- `docs/m0/03_ENTITY_MODEL.md`
- `docs/m0/04_CONTRACTS.md`
- `docs/m0/05_DECISIONS.md`
- `docs/m0/06_TICKETS.md`
- `docs/m0/07_ACCEPTANCE.md`
- `docs/m0/08_SCHEDULE_AND_BLOCKERS.md`
- `docs/m0/11_AMENDMENT.md`
- `docs/m0/contracts/examples.json`
- `docs/m0/contracts/schemas.json`
- `infra/staging/ops/validate-release-record.mjs`
- `infra/staging/ops/verify-migrations.mjs`
- `packages/contracts/src/generated/examples.json`
- `packages/contracts/src/generated/schemas.json`
- `packages/database/migrations/070_mg05_pnc_foundation.sql`
- `packages/database/src/index.ts`
- `packages/database/src/operations.ts`
- `packages/database/src/pnc-worker.ts`
- `packages/database/src/pnc.ts`
- `packages/domain/src/operations.ts`
- `tests/e2e/bm013-http-helpers.ts`
- `tests/e2e/operations-pagination.spec.ts`
- `tests/e2e/personal-entries-capabilities.spec.ts`
- `tests/e2e/safe-drops.spec.ts`
- `tests/e2e/v1-browser-read-workflows.spec.ts`
- `tests/integration/evidence-queue.test.ts`
- `tests/integration/mg04-operations-foundation.test.ts`
- `tests/integration/pnc-foundation.test.ts`
- `tests/integration/pnc-migration.test.ts`
- `tests/support/disposable-database.mjs`
- `tests/unit/historical-restore-wrapper.test.ts`
- `tests/unit/operations-foundation.test.ts`
- `tests/unit/operations.test.ts`
- `tests/unit/staging-deployment.test.ts`
- `tests/unit/v1-daily-operations-qa-remediation.test.ts`

New migration SHA-256 (raw bytes and LF migration ledger): `ece0d5fd51199fff6e4646ff3495565f7e7ffbd62ca337bec09fe76ac406cbd2` — `070_mg05_pnc_foundation.sql`.

Protected approved migration hashes (Git blob and checkout match):

```text
File | approved Git blob SHA-256 | checkout raw-byte SHA-256
001_foundation_identity.sql | b69a3329bd675d4dc2724ee189aef700074fc4a719e8faff0a45cac971b9ba7b | b69a3329bd675d4dc2724ee189aef700074fc4a719e8faff0a45cac971b9ba7b
002_mutation_primitives.sql | b60e4873c3762378ab1ff2edf069a9486e53d39da3c69979c961bfb059b5789f | b60e4873c3762378ab1ff2edf069a9486e53d39da3c69979c961bfb059b5789f
003_location_contract.sql | f7bf833479758e0038e60fd113b9711df500d2715efb7562ba82ec581529151a | f7bf833479758e0038e60fd113b9711df500d2715efb7562ba82ec581529151a
004_delivery_lifecycle.sql | 306baf3e2c206679ae58387d1bab5ea573883b31b14227a18168f8f7ef122835 | 306baf3e2c206679ae58387d1bab5ea573883b31b14227a18168f8f7ef122835
005_identity_sessions.sql | f68a9ab25d54f447f4d6a24b926a6d24c77ad4def01e5643498ff2360ae53928 | f68a9ab25d54f447f4d6a24b926a6d24c77ad4def01e5643498ff2360ae53928
006_access_policy.sql | c83891d302408fff94b1c59886524cbf62ad8baf7fc288689ff64a93c497b713 | c83891d302408fff94b1c59886524cbf62ad8baf7fc288689ff64a93c497b713
007_support_grants.sql | 78cfd5aa98511fb9106e3a99c81f70c453f6f7269c7e4b06d9ec486859d48bcc | 78cfd5aa98511fb9106e3a99c81f70c453f6f7269c7e4b06d9ec486859d48bcc
008_auth_security_remediation.sql | 3aa63ac0bc28789ba24a2b485d20838cdb3915f60fd8a2b67d1c405ea8d5b18f | 3aa63ac0bc28789ba24a2b485d20838cdb3915f60fd8a2b67d1c405ea8d5b18f
009_support_scope_policy.sql | 80fda61614900bf938335e72d16947edda58986c91d878b14ea870631c6c164f | 80fda61614900bf938335e72d16947edda58986c91d878b14ea870631c6c164f
010_authority_reconciliation.sql | c34f8b4a1c5ac24c472d25a41d5f2886a1b9cf35c7e3315f2bbae37b99102b36 | c34f8b4a1c5ac24c472d25a41d5f2886a1b9cf35c7e3315f2bbae37b99102b36
011_canonical_support_location_scope.sql | f16694f9fbac6060b539ad27a0dd88adc4eff5add022df001045ed907e276bc4 | f16694f9fbac6060b539ad27a0dd88adc4eff5add022df001045ed907e276bc4
012_evidence_metadata.sql | fe576262032ff94e877b93d6fccfa619b59e09dc077f1209920eb8d94a387039 | fe576262032ff94e877b93d6fccfa619b59e09dc077f1209920eb8d94a387039
013_durable_jobs.sql | 83bac534f453a9177c26cafdc95b94964dda0914a3d463f332475c39e94e6d26 | 83bac534f453a9177c26cafdc95b94964dda0914a3d463f332475c39e94e6d26
014_evidence_storage_key_constraint.sql | 337a352487fafdc324a797478f8a138ccdd2dfca8cea100e3ea969ad1d686959 | 337a352487fafdc324a797478f8a138ccdd2dfca8cea100e3ea969ad1d686959
015_mg02_security_remediation.sql | f49092db9496fe296db4ed6291a730778dc09384274c46c3a07a9a046595ca51 | f49092db9496fe296db4ed6291a730778dc09384274c46c3a07a9a046595ca51
016_worker_queue_command_boundary.sql | 6510849ac33fa56169cc112b7045c07a747dd17fceb480a5f41e433522b2e82d | 6510849ac33fa56169cc112b7045c07a747dd17fceb480a5f41e433522b2e82d
017_worker_capability_authority.sql | ef48f39c55193305d6ac6518913ad9025fd0c16b1f1d63b47ef96c15df2015be | ef48f39c55193305d6ac6518913ad9025fd0c16b1f1d63b47ef96c15df2015be
018_app_delivery_capability_confidentiality.sql | 4008478bc8e6bb0fa5862c7baa2cddab863e4acd5355c10b68345d3a21bed0c0 | 4008478bc8e6bb0fa5862c7baa2cddab863e4acd5355c10b68345d3a21bed0c0
019_evidence_intake_authority.sql | 4cdb1f6c6ebf494e97dd90275dd11d14fed11eca092c58a640c0363895b5ed2a | 4cdb1f6c6ebf494e97dd90275dd11d14fed11eca092c58a640c0363895b5ed2a
020_evidence_content_commands.sql | 7425bfbfb71bb50a7c37e4a5cac4a20ecb12ea05b6b982e8e3bc63e79d169b25 | 7425bfbfb71bb50a7c37e4a5cac4a20ecb12ea05b6b982e8e3bc63e79d169b25
021_evidence_verification_queue.sql | d1691c4fe12eb0a5f8d6369d9c34fa69cb120eab2019e148036f6a0b1fbc1c98 | d1691c4fe12eb0a5f8d6369d9c34fa69cb120eab2019e148036f6a0b1fbc1c98
022_evidence_verification_queue_poisoning_remediation.sql | 169b33c6c051dace221448bd664842ceb3e96d471081b4ad716c9ddac3800901 | 169b33c6c051dace221448bd664842ceb3e96d471081b4ad716c9ddac3800901
023_evidence_verify_canonical_payload.sql | ee665ce589a14a41f51838e9ffd40e7d6729c9f74169425f0d65f8e8a7e1fcdb | ee665ce589a14a41f51838e9ffd40e7d6729c9f74169425f0d65f8e8a7e1fcdb
024_evidence_verify_operation_recovery.sql | f8ed408a104cd9b5b1c4b53c88db1dbcc75af0f07d708f30bfe6b148665e8581 | f8ed408a104cd9b5b1c4b53c88db1dbcc75af0f07d708f30bfe6b148665e8581
025_evidence_upload_context.sql | 0b78a87733c96f94949163479c9986695d27893120b312c693f99f593ac2fd79 | 0b78a87733c96f94949163479c9986695d27893120b312c693f99f593ac2fd79
026_evidence_upload_context_authenticated_authority.sql | f77559b360b150e62a3704f6a9b5b507944a880ebae86bc0fef54be6b75bf838 | f77559b360b150e62a3704f6a9b5b507944a880ebae86bc0fef54be6b75bf838
027_schedule_foundation.sql | 6f488afe235df5cc22ba228f8b5068b78e861fc6541b6a0ba6ea9c01d45b2ddd | 6f488afe235df5cc22ba228f8b5068b78e861fc6541b6a0ba6ea9c01d45b2ddd
028_bm009_schedule_contract_bridge.sql | bebb43e86e4461e1c48591cfd2d87d84ad4372d60022d89ca8b9e6e61e75c73b | bebb43e86e4461e1c48591cfd2d87d84ad4372d60022d89ca8b9e6e61e75c73b
029_bm009_schedule_read_replay_hardening.sql | af078938873c854f516f8efd2b23df92d2fdbf2db9be2f2616230eaf1a75106d | af078938873c854f516f8efd2b23df92d2fdbf2db9be2f2616230eaf1a75106d
030_bm010_live_access_foundation.sql | 07626fdde5b4e6b229ae86651772786280f3abf23e7892867c1b8eb36bd1f274 | 07626fdde5b4e6b229ae86651772786280f3abf23e7892867c1b8eb36bd1f274
031_bm011_support_grants.sql | 9c982a7575b766d41f8fa655434cfd25fa7e3f7a2e0826757d7f4d125cad2c73 | 9c982a7575b766d41f8fa655434cfd25fa7e3f7a2e0826757d7f4d125cad2c73
032_mg04_operations_safe_drops.sql | 7dfb7207aaf627cd7c43989d3dd463405a7c829b3879d60cf348b573981a4731 | 7dfb7207aaf627cd7c43989d3dd463405a7c829b3879d60cf348b573981a4731
033_mg04_business_day_concurrency.sql | 26a36da3b4d79999481460872759cfa3a34904475c4b43da3231189003e1ae10 | 26a36da3b4d79999481460872759cfa3a34904475c4b43da3231189003e1ae10
034_mg04_operations_payouts.sql | 66cb651474fc700fa329de0b73a30b7e02faffb23d497a6747d6c60140849976 | 66cb651474fc700fa329de0b73a30b7e02faffb23d497a6747d6c60140849976
035_bm013_foundation_followup.sql | 4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b | 4b58582a5e44ee879549c9ee18c016a568bd36ba1e0be4158b346fe4e429b63b
036_bm014_payout_revisions.sql | ff85d0fc5afab5fb92177eabac449f944d8d2d5e917d8e62d133d3ba682f7c84 | ff85d0fc5afab5fb92177eabac449f944d8d2d5e917d8e62d133d3ba682f7c84
037_bm014_cancellation_reason_visibility.sql | 5fca122a344afe83cf5996b6aa6f959b932ec739da5d65a4a1d01cce463859dd | 5fca122a344afe83cf5996b6aa6f959b932ec739da5d65a4a1d01cce463859dd
038_bm015_timekeeping_foundation.sql | e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865 | e806fb37adbf204f821a453c7699640728080d327857fbeecd6790c9a4552865
039_bm015_application_foundation_bridge.sql | f15f0ac6caddb55b3d8b417c7ad2bf49e45f93e9d0c9d2a7cd51d6decaeda0d6 | f15f0ac6caddb55b3d8b417c7ad2bf49e45f93e9d0c9d2a7cd51d6decaeda0d6
040_bm015_manager_time_log_creation.sql | cab4062e60cac3bd04d3bc0e69df10c99b3cd5e15db7c9bb419adcee29a8cd68 | cab4062e60cac3bd04d3bc0e69df10c99b3cd5e15db7c9bb419adcee29a8cd68
041_bm015_employee_location_creation.sql | 00b1dae4b25b4ac23d45665c6dfed81736daee6d9b1e396b610a77b460385f45 | 00b1dae4b25b4ac23d45665c6dfed81736daee6d9b1e396b610a77b460385f45
042_bm016_payroll_advances_allocations.sql | 5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca | 5a1ef6f1d9c2ef4189ff4fce810f3e221a0f94a6a65fb055e5b3d50192f13aca
043_bm016_application_contract_alignment.sql | e1e401b9891d734c2c622cd01d63e723db128ecb0e738a1157ca824627c7f029 | e1e401b9891d734c2c622cd01d63e723db128ecb0e738a1157ca824627c7f029
044_bm017_pos_reports_sales.sql | 3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f | 3f319070263a54ee5dc4cca8dab570302c3089c0ec21384f38ba11d5ee15f78f
045_empty_payout_day_snapshot.sql | b57f4d16e8e4b0288547420d42f3daea271062ae8ea20ee2a7b63760e88d193d | b57f4d16e8e4b0288547420d42f3daea271062ae8ea20ee2a7b63760e88d193d
046_v1_discovery.sql | 8128d9a8713a98e4a445afe3383df08df8b9b71ea1d67113d47b2f09a9c08aea | 8128d9a8713a98e4a445afe3383df08df8b9b71ea1d67113d47b2f09a9c08aea
047_schedule_people_discovery.sql | 7bd948d0da15cb8a198c029eafa85e2b3a62f86665a4ab5d66ec0696b3f93a69 | 7bd948d0da15cb8a198c029eafa85e2b3a62f86665a4ab5d66ec0696b3f93a69
048_payout_snapshot_business_day_guard.sql | 477070b47fc5911e514684a8804c385fbefc36e96f0a96c2d5a6c6093b783a13 | 477070b47fc5911e514684a8804c385fbefc36e96f0a96c2d5a6c6093b783a13
049_v1_configuration_support_bootstrap.sql | 58fa43cc5f33d8c928122eb6a2b8bc4c91f2d70a903c749c98dceffd1697cc44 | 58fa43cc5f33d8c928122eb6a2b8bc4c91f2d70a903c749c98dceffd1697cc44
050_v1_configuration_helper_execute_hardening.sql | f965f3067ea015e14f1802257fe3f8ebd327fc8ac177d2232e0fb8415f8bdf5d | f965f3067ea015e14f1802257fe3f8ebd327fc8ac177d2232e0fb8415f8bdf5d
051_v1_first_business_bootstrap.sql | e929257adfe608bbcae6e97eccd3fce4334c06cb00c99bd1fd4c35a0532710ea | e929257adfe608bbcae6e97eccd3fce4334c06cb00c99bd1fd4c35a0532710ea
052_v1_controlled_user_enrollment.sql | 32e53d44fc0b4dd36faf4c65b51930d4c783fdc19e00a60eece6bb0daf68f69f | 32e53d44fc0b4dd36faf4c65b51930d4c783fdc19e00a60eece6bb0daf68f69f
053_v1_daily_operations_readiness.sql | 9bc9e7a8723af186a1b98891e8c1f21c509e8735605b1e150d81d81f18148bb0 | 9bc9e7a8723af186a1b98891e8c1f21c509e8735605b1e150d81d81f18148bb0
054_v1_transaction_lifecycle.sql | c634f85d1d2eab1f34339370a44d6a9ddd24cdc1073cecd1cee6a1536c6e4b8d | c634f85d1d2eab1f34339370a44d6a9ddd24cdc1073cecd1cee6a1536c6e4b8d
055_v1_daily_operations_qa_remediation.sql | a6ffb4d5e77ffaf5ff39a7e5936ebc85431e04eac6dd5a40d4c2a9f2d38fded7 | a6ffb4d5e77ffaf5ff39a7e5936ebc85431e04eac6dd5a40d4c2a9f2d38fded7
056_v1_operations_admin_ux.sql | 4bffcee3760b81671e9bf20b925f24d9544ad48909b7ee1ac9ba60f8368bd72e | 4bffcee3760b81671e9bf20b925f24d9544ad48909b7ee1ac9ba60f8368bd72e
057_v1_operations_admin_ux_qa_remediation.sql | 849b0eb01cdc9783c81929d46055d145547db51995b72ad6dcb551ec6b82df45 | 849b0eb01cdc9783c81929d46055d145547db51995b72ad6dcb551ec6b82df45
058_employee_operations_defaults_and_schedule_picker.sql | 80952f6b95daf7018992c98820c043018bd5c704c8a16608b3e88aae814906a0 | 80952f6b95daf7018992c98820c043018bd5c704c8a16608b3e88aae814906a0
059_personal_entries_capability_ux.sql | 29a52d1d73963a920996df36ea5633031156753762a5d7748a774163670f659c | 29a52d1d73963a920996df36ea5633031156753762a5d7748a774163670f659c
060_schedule_override_coverage_ux.sql | c1a9fc3d740c4321f43529c456232a27646d9fa6a899356cf092420f24024bf0 | c1a9fc3d740c4321f43529c456232a27646d9fa6a899356cf092420f24024bf0
061_schedule_coverage_qa_remediation.sql | 25fa61b494d644d0f5b904cb6f7c9ae543338ad9ff0337380c25861b45ce50eb | 25fa61b494d644d0f5b904cb6f7c9ae543338ad9ff0337380c25861b45ce50eb
062_schedule_publication_review_receipts.sql | c24d735ac1389bb92853f31007cd32ac31b1ce2a1b3ae968003c1fef1739f973 | c24d735ac1389bb92853f31007cd32ac31b1ce2a1b3ae968003c1fef1739f973
063_weekly_workforce_comparison.sql | 023924387530a7b9c5578c2634cecdf78df212bb109b5c6a7f051e525f978ef8 | 023924387530a7b9c5578c2634cecdf78df212bb109b5c6a7f051e525f978ef8
064_weekly_workforce_privacy_remediation.sql | 48efff0764950427d28ca3f43c9223709554145eaf85385a86205d47c7cac65b | 48efff0764950427d28ca3f43c9223709554145eaf85385a86205d47c7cac65b
065_bm020_fuel_operations.sql | 6246270be19f95599e5d059c1eb999f0c7a0a9429a2f317f0e93612b190804ac | 6246270be19f95599e5d059c1eb999f0c7a0a9429a2f317f0e93612b190804ac
066_bm020_employee_fuel_history.sql | 037d20f6eadb653f1eccffb4628e6b0f5ca0f61f87cb2039972591c239cae9d5 | 037d20f6eadb653f1eccffb4628e6b0f5ca0f61f87cb2039972591c239cae9d5
067_bm021_ebt_shift_contributions.sql | 8602246a3bc7635a979976b977738525815bcc87272d7df3011c7cf1123e373c | 8602246a3bc7635a979976b977738525815bcc87272d7df3011c7cf1123e373c
068_bm021_assignment_ebt_reads.sql | f67199244ed804f395224cefb2bba7adfabaf43ef8792747952a3d8a5b467208 | f67199244ed804f395224cefb2bba7adfabaf43ef8792747952a3d8a5b467208
069_bm022_lottery_cells.sql | 692bc69ec20e881b567f1061e6332b5bbe11593c804cd48c1652d5a03b4ef6b9 | 692bc69ec20e881b567f1061e6332b5bbe11593c804cd48c1652d5a03b4ef6b9
```

## Final gate and cleanup

**PASS, exit 0:** $env:VITEST_MAX_WORKERS='1'; corepack pnpm check.
Authoritative log: .local/mg05-continuation-check-v5.log. This was one complete
root execution on the final source/migration, not separately executed checks.
Log SHA-256: df9556602debe3519083b57fb2d1ef61a96866f6fb3f20935244dffd89eaab25.

| Stage | Actual result |
|---|---|
| env:check | PASS: Node 24.21.0, pnpm 12.3.4, native isolated local configuration |
| lint | PASS, zero warnings |
| typecheck | PASS across all applicable workspaces |
| contracts:check | PASS: 19 event bindings, 188 schema examples (87 valid / 101 expected invalid), 59 semantic examples (37 valid / 22 expected invalid with exact reasons) |
| test:unit | PASS: 666 tests / 55 files, 74.75 seconds; skips 0, test retries 0 |
| test:integration | PASS: 785 tests / 54 files, 890.48 seconds; skips 0, test retries 0; migrations 001–070 replay unchanged |
| build | PASS: all applicable packages, worker and Next application |
| test:e2e | PASS: 123 tests, 5.3 minutes; skips 0, retries 0, one worker; local Chrome 155.0.8059.79 |

Desktop (1280/1366px) and mobile (390px, plus retained 320px checks) ran in the full
suite. Selector-free PNC creation/correction, missing-config draft preservation,
stale conflict recovery, inactive-assignment own corrections, original/history
attribution and capability-aware controls passed. The broad suite also retained
unrelated Operations/Fuel/EBT/Lottery/POS/payroll/privacy regression cases; no
coverage percentage or genuine adapter acceptance is claimed.

Actual targeted diagnostic commands, kept separate from the root gate:

- corepack pnpm exec vitest run --config vitest.integration.config.ts
  tests/integration/pnc-foundation.test.ts tests/integration/pnc-migration.test.ts
  --no-file-parallelism: final v11 PASS 18/18 / 2 files / 25.66 seconds / 0 skips.
- corepack pnpm exec vitest run --config vitest.integration.config.ts
  tests/integration/evidence-queue.test.ts
  tests/integration/mg04-operations-foundation.test.ts --no-file-parallelism:
  focused repair PASS 85/85 / 2 files / 24.44 seconds / 0 skips.
- corepack pnpm build: diagnostic PASS; the final root gate built again.
- corepack pnpm test:e2e -- tests/e2e/operations-pagination.spec.ts
  tests/e2e/personal-entries-capabilities.spec.ts tests/e2e/safe-drops.spec.ts
  tests/e2e/v1-browser-read-workflows.spec.ts: diagnostic v3 PASS 4/4 / 42.2 seconds
  / 0 skips / 0 retries. Full final E2E followed in the exact gate.

Cleanup: E2E wrappers stopped their task-owned web/workers and removed temporary
private uploads. The final outage database
bm_outage_7b56f4e3bddd4fa28ae9cc2c194f0ace_test was removed with absence verified.
Earlier diagnostic outage databases were also removed; failure fixture evidence
was copied to unique ignored .local/e2e-failure-evidence directories before
temporary upload cleanup. No supplied original or external account was changed.

corepack pnpm dev:infra:stop passed after the final root gate; the task-owned
PostgreSQL service stopped and its ignored cluster data is retained for QA.
pg_ctl status returned the expected exit 3 (no server running).
Task-owned test/web/worker process inspection returned no remaining matching
processes. No unrelated process/service was stopped. The original previous-turn
cluster removal remains recorded in the retained original draft record; this
continuation retains its new stopped local cluster.

Retained ignored evidence: prior .local/mg05-validation-8d467a3b923b4d299c9abb05ed738a10,
all .local/mg05-continuation-*.log runs (including initial failures/interrupted
attempts), original draft .local/mg05-foundation-record-before-continuation.md,
query plans under .local/test-evidence/query-plans-*, browser reports/traces,
owner snapshots and protected migration manifests. Dependencies, synthetic .env,
native 18.6 binaries and cache remain; production/provider credentials were not
used. Final protected verification snapshot: .local/mg05-preservation-OWkohq.

node .local/mg05-verify.mjs PASS: 69 protected raw-byte/Git-blob hashes match.
node .local/mg05-owner-verify.mjs PASS: all ten original owner-document raw hashes
match .local/mg05-preservation-2tmb76/owner-documents.json. git diff --check PASS.
The first staged diff check found surplus EOF blank lines in the preserved draft
pnc-migration test; only that whitespace was removed. Final git diff --cached
--check passed on all 40 staged files. No behavior or assertion changed after the
successful root gate.
All schema changes remain in additive 070; exact hash is above. The local commit
SHA, parent and clean worktree result are reported in the final handoff. Focused
independent MG-05 QA is next; merge/release are not authorized by this record.

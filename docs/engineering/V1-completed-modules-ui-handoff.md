# V1 completed modules UI handoff

Prepared: 2026-09-25

Task: Finish V1 selector usability and acceptance; resolve exact contract gaps

Branch: `codex/v1-completed-modules-ui`

Required validation start: `1886c431538ef70f33aceedfab5978402690bffa`

Original protected base: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`

## Authoritative current status

Verdict: **READY FOR INDEPENDENT WHOLE-BRANCH QA**.

Every included workflow supported by an approved API is implemented and validated,
including bounded selector search/continuation and the previously unproven browser
mutations. The approved configuration provisioning and support-request bootstrap
decisions are implemented and validated. No raw-ID fallback, unrestricted directory,
invented financial policy or owner-controlled support activation was added.

Independent QA and merge approval remain required. Production deployment is separate.

## Ordered commits

1. `3e726258863fd250724c34f4e80e8c0e34fc015c` - empty payout-day snapshot support.
2. `e4c01e62d69270e9d363a99e13acc22863ae5e49` - authorized discovery APIs.
3. `305f059` - initial selector integration.
4. `cebf06ead347ce8a55782bc69d473ed05bbadeaa` - migration 047 privilege cleanup.
5. `b3cc772` - additive payout snapshot guard and permanent migration privilege assertion.
6. `b0aef63` - complete selector controls, visible refresh success and browser mutation acceptance.
7. Documentation commit - reported in the final delivery response because it cannot contain its own SHA.

## Coverage register

| Capability | Result | Evidence |
|---|---|---|
| Empty authorized payout day | Completed and tested | Empty payout list and exact zero Safe Drop totals; focused regression and integration suite pass. |
| Paginated selectors | Completed and tested | Search, reset, dedupe, loading, empty, exhausted, failed and stale states; generation guard prevents late-response replacement; location/component changes invalidate state. |
| Later-page selection | Completed and tested | Browser fixture creates 27 UUID-ordered PNC machines, loads page two, selects `Later-page PNC` from the returned DOM option and successfully creates the USD 12.34 PNC Safe Drop. |
| Operations, Schedule, Workforce, Pay, POS, Administration selectors | Completed and tested | All discovery-backed selectors expose bounded user search and continuation without automatic scanning or result counts. |
| Employee-location lifecycle | Completed and tested | Browser creates the relationship, updates payroll state, and verifies persisted version 2 / active / configured. |
| POS recovery and replacement | Completed and tested | Browser uploads, verifies, submits, reloads, reopens in a fresh session, replaces, and verifies immutable version 1 replaced / version 2 current lineage. |
| Membership and permission commands | Completed and tested | Exact-email account lookup, membership create/update, permission delegate/revoke, visible success, and persisted role/version/revocation assertions. |
| Owner support approve/revoke | Completed and tested | Canonically seeded addressed request, owner approval/revocation, visible success, persisted revoked version 3. This does not prove bootstrap. |
| Configuration provisioning | Blocked by exact decisions | Discovery and consuming forms work for provisioned values; no approved ordinary-user lifecycle exists. See decision table. |
| Support request bootstrap | Blocked by exact decision | Addressed owner-side lifecycle is complete; pending administrator target identification is not approved. See decision table. |
| Global support directory, owner activation, editable fixed rounding policy | Unsupported/outside scope | Each would violate current privacy or accepted policy boundaries. |

## Selector behavior

`useDiscovery` issues only the initial bounded page, an explicit search, an explicit
load-more request or a mutation refresh. Search changes clear cursor/results before
replacement. Continuations retain the applied query. IDs are deduplicated across
pages. A request generation token prevents stale responses from changing newer
search/location state. Disabled authority clears results. The UI distinguishes
loading, empty, more-available, exhausted, failed and stale-continuation states and
offers retry where applicable.

Location discovery remains session/location/kind/query/limit bound by signed cursor;
administration discovery remains owner/partner scoped. The browser test asserts
cache privacy, deterministic signature tampering rejection and cross-location cursor
substitution rejection. No hidden total is returned or rendered.

## Configuration decisions

| Area | Existing evidence | Exact question | Recommended choice | Alternatives | Release effect |
|---|---|---|---|---|---|
| Evidenced sales categories | M0 requirements make categories optional evidenced POS fields. Migration 046 reads tenant `sales_categories`; no approved mutation, effective-date, disable, rename or historical-label contract exists. Historical sales retain submitted category JSON/source references. | Who may create/rename/disable a category, is it tenant- or location-scoped, when is a change effective, and which label is shown for historical sales? | Tenant-owned, owner/partner-managed effective-dated categories; immutable ID; rename creates a new effective label; disable blocks new use while historical submissions retain their captured label/source. | Fixed system list; location-owned lists; immutable create-only categories. | Category discovery remains usable for provisioned tenants, but ordinary-user setup cannot ship until selected and contracted. |
| Calculation policy | D-39 fixes monetary rounding to string ID `half_away_from_zero_v1`; no editable payroll formula is approved. Migration 038 rate input currently accepts a UUID `calculation_policy_id`, while discovery reads fixture UUIDs from tenant settings. | Should the UUID rate field be removed/replaced by the fixed D-39 string, or should a reviewed registry map UUIDs to fixed versioned calculation semantics? | Remove tenant CRUD and align the rate contract/storage to the fixed D-39 string policy through a separately reviewed forward migration. | System registry with immutable UUID-to-policy mapping; defer calculation-policy selection entirely. | Current provisioned selector works, but production provisioning must not fabricate UUID policy semantics. This mismatch blocks declaring payroll policy setup complete. |
| Workweek policy / employer grouping | D-08 and AT-26 keep employee-location payroll separate in P1; workweek/employer grouping is optional future policy and must not silently consolidate. Migration 038 accepts nullable UUID references but defines no lifecycle. | Is a P1 workweek record needed now; if so, what employer scope, week boundary, effective dating, change history and historical-pay effect apply? | Keep it nullable and nonblocking in V1; defer editable provisioning until overtime/consolidation semantics are approved. | System-defined week-boundary registry; tenant effective-dated employer groups; location-only schedule labels. | No V1 local estimate is blocked. Do not ship a workweek-policy CRUD screen or imply cross-location payroll behavior. |

No Foundation command/API/UI was added because each provisioning option would select
material authorization, history or financial semantics absent from approved requirements.

## Support bootstrap decision

Migration 031 requires the active platform administrator to request its own exact
tenant/location scope. Enrollment is a privileged row in
`bm_auth.platform_administrators`; an ungranted administrator receives pending state
and has no tenant/location discovery. Owners may approve/revoke an addressed request
but may not create or activate access for that actor. There is no approved target
identification mechanism, and an unguessable tenant/location ID is not authorization.

Exact decision: how does an enrolled but ungranted administrator obtain an owner-
intended tenant and location scope without a global directory or preexisting business
access?

Recommended choice: an owner issues a single-use, short-lived, scoped support-request
invitation naming the administrator and exact locations. Redemption only permits that
administrator to submit the canonical request; it grants no business access. The owner
must still approve, and the administrator must explicitly activate the approved grant.

Alternatives: a privileged operator issues the same scoped invitation after verified
contact, or an owner communicates a separately approved exact-location challenge code.
Do not expose tenant search, treat raw IDs as authority, let owners activate support,
or widen platform-admin reads. Release effect: owner-side approval/revocation is ready;
self-service request/activate remains unavailable until this decision is approved and
specified.

## Migration and security

Migrations 001-044 remain immutable. Migrations 045-047 are byte-identical to the
required starting SHA:

| Migration | SHA-256 |
|---|---|
| 045 | `b57f4d16e8e4b0288547420d42f3daea271062ae8ea20ee2a7b63760e88d193d` |
| 046 | `8128d9a8713a98e4a445afe3383df08df8b9b71ea1d67113d47b2f09a9c08aea` |
| 047 | `7bd948d0da15cb8a198c029eafa85e2b3a62f86665a4ab5d66ec0696b3f93a69` |
| 048 | `477070b47fc5911e514684a8804c385fbefc36e96f0a96c2d5a6c6093b783a13` |

Migration 048 is an additive repair for migration 045's empty-day set-returning helper
gap. Its narrow security-definer trigger materializes the canonical business day before
the snapshot foreign key is checked, uses `search_path = pg_catalog`, has no PUBLIC/app/
worker execute grant, and revokes the temporary schema CREATE privilege. The migration
itself fails if `bm_queue_executor` retains CREATE; `checkApplied` repeats that assertion
permanently for clean, replay and upgrade cases. Existing runtime/worker RLS, function
execution and table-grant assertions remain in the migration suite.

Rollback is forward-fix only: do not rewrite 001-048 or delete retained business,
revision, audit or outbox history. UI rollback removes the selector client/integrations
and browser additions; migration 048 requires a separately reviewed additive rollback.

## Validation and browser evidence

Focused results on the exact pre-documentation tree:

- `corepack pnpm lint`: PASS.
- `corepack pnpm typecheck`: PASS.
- `corepack pnpm build`: PASS; static collection logged known Better Auth schema
  diagnostics against the development URL but the command exited 0.
- Empty-payout focused integration: PASS, 1 passed / 20 skipped.
- Integration and migration/security run: PASS, 30 files / 579 tests in 345.24s.
- Persisted V1 browser journey: PASS, 1/1 in 14.3s; no unexpected console, page,
  request or API errors.
- `git diff --check`: PASS apart from Git's informational LF-to-CRLF warnings.

The required final normal `corepack pnpm check` was run once after the implementation
and failed in the unit stage with 449/450 passing because the workforce parser test
still expected a client-supplied calculation-policy UUID. The test was corrected to
assert the approved server-owned policy boundary; its focused rerun passed 3/3 and
the complete unit suite then passed 450/450.
The aggregate stopped before integration, build, and E2E and was not rerun or
reclassified. The earlier aggregate that failed 578/579 on retained executor CREATE
also remains a failed historical run.

Inspected populated screenshots:

- `v1-operations-persisted-desktop.png` at 1366px: later-page PNC Safe Drop, payouts
  and exact totals are visible.
- `v1-pay-persisted-phone.png` at 390px: private advance state is readable without
  horizontal overflow.
- `v1-pos-persisted-desktop.png` at 1366px: version 2 current and version 1 replaced
  recovery rows, clean evidence and current detail are visible.
- `v1-administration-320.png` at 320px: searched membership, revoked permission,
  revoked addressed support grant and assignments remain usable without overflow.

## Next dependency-ready work

The calculation-policy alignment, sales-category lifecycle, and privacy-safe support
invitation decisions were approved and implemented in migration 049. The next
dependency-ready task is independent QA of the configuration and invitation races,
followed by lead approval for merge. No deferred workweek grouping or unsupported
daily-operation module is unlocked by this change.

## Approved V1 configuration closure

- Migration `049_v1_configuration_support_bootstrap.sql` is additive; migrations
  001-048 remain byte-identical. It introduces the `sales_categories` functional
  permission, stable tenant category definitions, location availability, definition
  and availability history, and evidenced-sales category snapshots.
- A tenant-scoped category grant covers current and future category identities.
  A location-scoped grant can change availability only at that location and cannot
  rename, activate, deactivate, or create shared definitions.
- `v1_hourly_earnings` version 1 is an immutable system policy. New rates select it
  automatically. Its rounding component remains `half_away_from_zero_v1`; existing
  policy UUIDs and historical payroll records are not remapped.
- Employer/workweek grouping remains nullable, separate per employee-location, and
  excluded from V1. The payday UI no longer presents an unfinished grouping control.
- Primary owners can issue 24-hour, revocable, exact-recipient support invitations.
  Only a hash is persisted. Redemption creates the existing requested grant state;
  owner approval and administrator activation remain separate operations.
- Rollback is forward-fix only for migration 049. UI/API rollback may remove the new
  workflows, but retained configuration, audit, invitation, and category snapshot
  records must not be deleted or rewritten.

Migration 049 SHA-256: `58fa43cc5f33d8c928122eb6a2b8bc4c91f2d70a903c749c98dceffd1697cc44`.

Focused acceptance on the final implementation:

- Clean reset/apply through migration 049 and unchanged replay: PASS.
- Configuration/support PostgreSQL suite: PASS, 6 tests; combined discovery run:
  PASS, 9 tests. Coverage includes future-category grants, history, revoked authority,
  competing updates, recipient binding, idempotent redemption, expiry, revocation,
  activation separation, and redemption/revocation races.
- Targeted migration regressions for exact-030 and populated-032 upgrades: PASS.
  The complete migration run reached 66/68 before two test-expectation updates; both
  affected cases passed on the focused rerun.
- Authenticated configuration browser journey: PASS, 1/1 at desktop and 390px,
  including category create/availability/history, invitation redemption, owner
  approval, and administrator activation.
- Final normal `corepack pnpm check` after the authorized policy-boundary correction
  initially failed at unit tests, 449/450; corrected focused workforce HTTP-boundary
  suite: PASS, 3/3; complete unit rerun: PASS, 450/450. That historical aggregate did
  not reach its later integration, build, or browser stages.

## Final validation closure

Starting state was verified on branch `codex/v1-completed-modules-ui` at
`1886c431538ef70f33aceedfab5978402690bffa` with a clean source tree before this
validation pass. The isolated environment used `COMPOSE_PROJECT_NAME=
bm_v1_completed_modules_ui_validation`, PostgreSQL on `127.0.0.1:55449`, and only
ignored local `.env` / `.local` state.

Payout failure reproduction and root cause:

- Command misuse was recorded first: `corepack pnpm test:e2e
  tests/e2e/v1-browser-read-workflows.spec.ts --project=chromium` failed because this
  repository has no named Playwright projects.
- The actual broader authenticated browser journey was reproduced with
  `corepack pnpm test:e2e tests/e2e/v1-browser-read-workflows.spec.ts` and failed in
  the payroll-payout step with UI alert `The requested payout was not found`.
- The failed request was the Payroll payout create call for `USD 50.00`; the selected
  `v1-browser-worker employee` remained visible, but no payout row was persisted for
  the browser journey.
- Foundation correctly preserved nondisclosing BM404 behavior. The demonstrated
  cause was an invalid/stale browser fixture authority state: `createTenantActor`
  created the worker membership at `statement_timestamp()`, while the test backdated
  the payout to `2026-09-25T09:30:00.000Z`. Migration 035 requires the pay-subject
  membership to be active at `NEW.occurred_at`, so the employee location was not an
  authorized pay subject for that historical payout instant.
- The correction is limited to the browser fixture: the worker membership is dated to
  `2020-01-01T00:00:00Z` before the payout step. The regression waits for the exact
  location payout POST, asserts HTTP 201, verifies `USD 50.00` is rendered, and proves
  the persisted `bm.operation_records` / `bm.payout_revisions` row has purpose
  `Payroll`, amount `5000`, the expected pay-subject employee location, and a
  non-null economic event. No production authorization, payout contract, idempotency,
  privacy behavior or financial effect was broadened.

Approved decision-boundary confirmation:

- Category delegation is functional: a tenant-scoped `sales_categories` grant covers
  the whole category lifecycle, including categories created after the grant. No
  per-category delegation is required.
- Tenant-wide category management and location-scoped availability management remain
  distinct. Location-scoped authority cannot create, rename, activate, deactivate, or
  otherwise mutate shared tenant definitions.
- Historical category snapshots and financial results remain unchanged; evidenced
  sales retain captured category/source JSON, and BM-017 fixtures now create approved
  category definitions instead of relying on obsolete hardcoded IDs.
- Calculation policy selection is server-owned. New V1 hourly earnings rates select
  `v1_hourly_earnings`; existing policy UUID references and historical payroll rows
  are not silently assigned guessed semantics.
- Support invitations are exact-recipient, hash-stored, revocable, single-use through
  idempotent redemption, and expire after 24 hours.
- Invitation redemption alone grants no business access. Owner approval and separate
  administrator activation are still required before any business shell/discovery
  access is available.
- Optional workweek grouping remains explicitly deferred; the V1 UI does not expose a
  grouping control or imply cross-location payroll consolidation.
- Event `configuration.sales-category.changed.v1` has synchronized canonical and
  generated definitions. The emitted payload is bounded and privacy-safe; it carries
  category and location identifiers plus action/revision metadata, not business
  evidence payloads or support invitation secrets.

Initial final-validation failures preserved:

- First post-payout aggregate `corepack pnpm check`: env, lint, typecheck,
  contracts, and unit passed; integration failed with 4 failed files / 27 passed
  files, 5 failed tests / 571 passed tests. Causes were direct Vitest env loading for
  V1 integration files, BM-017 fixtures that lacked now-required configured category
  rows, and default PUBLIC execute visibility on V1 configuration helper routines.
- Second aggregate after targeted fixes: env, lint, typecheck, contracts, unit, and
  most integration passed; migration integration failed with 1 failed file / 30 passed
  files, 1 failed test / 584 passed tests because a migration replay expectation still
  sliced the last 19 migrations after additive migration 050. The stale assertion was
  updated to the last 20 migrations.

Final required gates on the corrected tree:

- `corepack pnpm contracts:check`: PASS; OpenAPI 3.1, 18 event bindings, 126 schema
  examples, and 59 semantic examples.
- Focused broader browser regression:
  `corepack pnpm test:e2e tests/e2e/v1-browser-read-workflows.spec.ts`: PASS, 1/1 in
  25.1s, including the persisted Payroll payout row and the V1 category/support
  workflows.
- Focused integration after the demonstrated fixes:
  `corepack pnpm exec vitest run --config vitest.integration.config.ts
  tests/integration/bm017-pos-foundation.test.ts tests/integration/evidence-queue.test.ts
  tests/integration/v1-configuration-support.test.ts tests/integration/v1-discovery.test.ts
  --no-file-parallelism`: PASS, 4 files / 71 tests.
- Focused migration regression:
  `corepack pnpm exec vitest run --config vitest.integration.config.ts
  tests/integration/migrations.test.ts --no-file-parallelism`: PASS, 1 file / 68
  tests.
- Final normal `corepack pnpm check`: PASS. Unit: 31 files / 450 tests. Integration:
  31 files / 585 tests. E2E: 64/64 tests in 2.5m. Build completed before E2E, and the
  outage database was removed and absence verified.
- `git diff --check`: PASS with only informational LF-to-CRLF warnings for modified
  test files.
- `git diff 1886c431538ef70f33aceedfab5978402690bffa --check`: PASS with the same
  informational LF-to-CRLF warnings.

Migration hashes and inventory:

- Migration 049 SHA-256:
  `58FA43CC5F33D8C928122EB6A2B8BC4C91F2D70A903C749C98DCEFFD1697CC44`.
- Migration 050 SHA-256:
  `F965F3067EA015E14F1802257FE3F8EBD327FC8AC177D2232E0FB8415F8BDF5D`.
- Migrations 001-049 were not modified by this validation pass. Additive migration
  050 only hardens helper function ownership/execute grants for internal
  configuration routines; it does not change runtime contracts, canonical events, or
  persisted business data.

Changed-file inventory:

- `packages/database/migrations/050_v1_configuration_helper_execute_hardening.sql`
  adds the privilege hardening forward migration.
- `tests/e2e/v1-browser-read-workflows.spec.ts` fixes the stale employee membership
  fixture date and adds persisted payout regression proof.
- `tests/integration/bm017-pos-foundation.test.ts` creates explicit configured sales
  categories for BM-017 evidenced sales fixtures.
- `tests/integration/migrations.test.ts` registers migration 050 and updates replay
  expectations.
- `tests/integration/v1-configuration-support.test.ts` and
  `tests/integration/v1-discovery.test.ts` load ignored local `.env` settings when
  run directly through Vitest.
- `docs/engineering/V1-completed-modules-ui-handoff.md` records this closure.

Cleanup and remaining gaps:

- Temporary payout inspection script was deleted. Only ignored local environment/data
  files remain for validation infrastructure.
- No complete in-scope UI or acceptance blocker remains. Independent whole-branch QA,
  lead approval before merge, and human approval before production release are still
  required.
- Rollback remains forward-fix only for migrations 049 and 050. Do not rewrite
  retained configuration, audit, invitation, category snapshot, payout, payroll or
  outbox history.

## Operations UI pagination and PNC validation fix

Starting state for this pass was verified on branch `codex/v1-completed-modules-ui`
at `7e34d36a6c2ccd79787fae1c3856f3b8591223c7` with a clean source tree.

Reproductions and root causes:

- Safe Drops, Payouts, and Vendors list routes already returned signed
  `next_cursor` values with bounded `limit` up to 100 and default 50. The Operations
  client fetched one initial page but discarded each cursor. Vendors were fetched with
  `limit=100`, so later-page vendors were silently unavailable only after larger data
  sets. Safe Drops and Payouts had no visible continuation control.
- Selecting `PNC Safe` without a PNC machine set the shared Operations `busy` state
  before client validation and returned early. That sent no mutation request, but it
  left the page controls disabled until a reload.

Fix:

- `apps/web/app/operations/operations-client.tsx` now keeps independent page state
  for Safe Drops, Payouts, and Vendors: loaded items, retryable cursor, loading state,
  and error text. Each `Load more` action sends exactly one bounded request using the
  server-returned cursor and the original route filters/snapshot state, merges records
  by record ID without reordering, prevents overlapping continuation requests, and
  preserves loaded records if continuation fails. Refresh restarts pagination for the
  current context so stale/invalid cursor errors do not mix old snapshots with new
  pages.
- Post-mutation refreshes restart all three lists from the selected current filters
  instead of appending into old snapshots.
- PNC Safe validation now runs before setting `busy`, preserves form input, sends no
  mutation request when the machine is missing, and allows a subsequent machine
  selection and successful save without reloading.

Browser evidence:

- New focused authenticated browser regression:
  `corepack pnpm test:e2e tests/e2e/operations-pagination.spec.ts`: PASS, 1/1.
  It covers more than one page for Safe Drops, Payouts, and Vendors; opens a
  later-page Safe Drop detail; opens a later-page Payout detail; loads and selects a
  later-page Vendor in a supported Vendor payout workflow; verifies duplicate vendor
  options are not introduced; verifies context reset clears later-page records and
  restores first-page continuation; verifies a canonical continuation conflict keeps
  loaded payout rows and exposes a refresh action; and verifies PNC validation sends
  no mutation, keeps form values, recovers controls, then persists a PNC Safe Drop.
- Viewport coverage in that regression includes 320px, 390px, and desktop widths for
  the changed controls.
- Existing V1 workflow was updated only to use explicit business dates for its
  Operations and POS records. Focused rerun:
  `corepack pnpm test:e2e tests/e2e/v1-browser-read-workflows.spec.ts`: PASS, 1/1.

Final validation:

- First normal aggregate after the Operations fix failed only in
  `tests/e2e/v1-browser-read-workflows.spec.ts` because the existing test relied on
  the browser's current date while creating 2026-09-25 Operations/POS records. The
  failure was preserved and the test fixture now selects the intended business date.
- Final normal `corepack pnpm check`: PASS. Unit: 31 files / 450 tests. Integration:
  31 files / 585 tests. E2E: 65/65 tests in 2.7m. The outage database was removed
  and absence verified.
- `git diff --check`: PASS with only informational LF-to-CRLF warnings for modified
  text files.
- `git diff 14869dca04c1e582a28a69aa9f26b4f48d9a6107 --check`: PASS with the same
  informational LF-to-CRLF warnings.
- Migrations 001-050 are byte-identical to the starting HEAD for this pass; no
  migrations, database/Foundation code, API routes, contracts/events, dependencies,
  lockfile, auth policy, or infrastructure files were changed.

Changed-file inventory for this pass:

- `apps/web/app/operations/operations-client.tsx` implements Operations list
  continuation and pre-busy PNC validation.
- `tests/e2e/operations-pagination.spec.ts` adds the focused authenticated browser
  regression.
- `tests/e2e/v1-browser-read-workflows.spec.ts` pins existing V1 Operations/POS
  fixture records to their intended business date.
- `docs/engineering/V1-completed-modules-ui-handoff.md` records this closure.

Cleanup:

- No task-owned disposable outage database remained after validation. Task-owned
  infrastructure should be stopped after commit; retained Docker volume data remains
  local validation data only.

## Hosted CI PNC Safe Drop follow-up

Starting state for this pass was verified on branch `codex/v1-completed-modules-ui`
at `2d893693c32adb385d1b75065a73f39bb51dac11` with a clean source tree.

Artifact access and initial failures:

- Hosted run `36217433468` and artifact
  `bm-test-failure-36217433468-1` could not be read in this environment because
  `gh` had no authenticated account or token configured. Commands attempted:
  `gh run view 36217433468 --repo abdulrahmanmuhamad/business-management --log-failed`
  and `gh run download 36217433468 --repo abdulrahmanmuhamad/business-management --name bm-test-failure-36217433468-1 --dir .local/ci-pnc-36217433468/artifact`.
  No cookies, credentials, or tokens were logged.
- The first local UTC reproduction attempt failed before browser execution because
  the isolated test database was not running on `127.0.0.1:55449`. After starting
  task-owned infrastructure, the pre-fix focused UTC browser run passed locally
  because the local database wall clock was before the fixed 2026 occurrence date.

Root cause:

- The hosted CI failure was a valid HTTP 422 from the existing Safe Drop contract:
  `PNC Safe` requires the selected PNC machine to be effective at
  `requested_occurred_at`.
- The focused browser test submitted the PNC Safe Drop occurrence as
  `2026-09-25T03:34` through the browser. In hosted CI around
  `2026-09-26T04:38Z`, the fixture-created PNC machine used
  `statement_timestamp() - interval '1 day'`, making `active_from` roughly
  `2026-09-25T04:38Z`, after the submitted occurrence. The server therefore
  rejected the otherwise valid UI submission as "PNC machine is unavailable for
  this occurrence." This was an invalid, wall-clock-sensitive test fixture rather
  than a production validation or authorization defect.

Fix:

- `tests/e2e/operations-pagination.spec.ts` now creates the pagination PNC machine
  with deterministic `active_from = '2020-01-01T00:00:00Z'`, explicitly before the
  test's historical safe-drop occurrence. Production validation, idempotency,
  authorization, business-date rules, money handling, API routes, contracts,
  migrations, dependencies, workflows, and infrastructure were not changed.
- The PNC submit assertion now reads the bounded JSON response body and includes it
  in the status assertion message while still requiring HTTP 201.

Validation:

- Focused Operations regression under hosted-like UTC process timezone:
  `TZ=UTC corepack pnpm test:e2e tests/e2e/operations-pagination.spec.ts`: PASS,
  1/1. It preserves missing-machine zero-mutation validation, form recovery,
  later-page Safe Drop/Payout/Vendor access, deduplication, context reset, and a
  successful PNC Safe Drop save.
- Broader V1 browser workflow under UTC:
  `TZ=UTC corepack pnpm test:e2e tests/e2e/v1-browser-read-workflows.spec.ts`:
  PASS, 1/1.
- Final normal `corepack pnpm check`: PASS. Unit: 31 files / 450 tests.
  Integration: 31 files / 585 tests. E2E: 65/65 tests in 2.5m. The outage
  database was removed and absence verified.
- `git diff --check`: PASS with only informational LF-to-CRLF warnings.
- `git diff 2d893693c32adb385d1b75065a73f39bb51dac11 --check`: PASS with the same
  informational LF-to-CRLF warning.
- Protected paths are unchanged: migrations 001-050, database/Foundation code, API
  routes, contracts/events, dependency files, workflows, and infrastructure. Full
  SHA-256 values remained `58FA43CC5F33D8C928122EB6A2B8BC4C91F2D70A903C749C98DCEFFD1697CC44`
  for migration 049 and `F965F3067EA015E14F1802257FE3F8EBD327FC8AC177D2232E0FB8415F8BDF5D`
  for migration 050.

Changed-file inventory for this pass:

- `tests/e2e/operations-pagination.spec.ts` stabilizes the PNC machine fixture and
  preserves a bounded response body in the HTTP 201 assertion.
- `docs/engineering/V1-completed-modules-ui-handoff.md` records this closure.

Cleanup:

- The ignored artifact directory `.local/ci-pnc-36217433468/` remains empty except
  for any local ignored directory structure created for the blocked artifact
  retrieval attempt. Task-owned infrastructure should be stopped after commit.

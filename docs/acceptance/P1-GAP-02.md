# P1-GAP-02 R1 — independent QA closure

Date: 2026-10-12

Ticket: `P1-GAP-02 R1 — remediate the four independent QA findings and close the remaining focused proof gaps`

Branch: `codex/schedule-overrides-coverage-ux-r1`

Approved base: `124b4afc778e971295e8b6e8675bf3dc94641dd6`

R1 starting candidate: `d9b7c934dbda4f5542c336f459dd65d879a06776`

R1 implementation candidate used for the immutable recovery build:
`ed4962080d7bd2d0eca715750bcfba072b62cf79`

The final documentation commit is reported in the handoff because a commit
cannot contain its own SHA. The approved base is an ancestor of the R1 starting
candidate. The worktree was clean at preflight. Nothing was pushed, merged,
deployed or sent to an external system.

## Closure matrix

| QA finding | Remediation | Focused proof | Result |
| --- | --- | --- | --- |
| QA-01: employee self-list depended on a grant-to-membership join and lacked natural planner proof | Migration 061 stores the authoritative `subject_membership_id` on each temporary coverage grant, backfills it, constrains it, and maintains it with a security-definer trigger. The self-list query now uses `(tenant_id, subject_membership_id, id)` directly. | `tests/integration/access-windows-application.test.ts`, test `applies temporary coverage scope and revocation on the next live decision`, with a 5,306-row skewed fixture and natural planner settings | Closed |
| QA-02: replacement publish could orphan or silently change dated overrides | A review RPC computes the effective disposition of every dated override against the proposed replacement. Publish locks the current schedule/version, recomputes impact, and requires the exact reviewed version and exact affected override ID set whenever impact is nonempty. Stale version, stale acknowledgement and changed override set fail closed. | Database replacement regression, scheduling integration tests, and owner browser journey | Closed |
| QA-03: employee conflicted edit recovery could retain an obsolete target/confirmation | On 409, the client reloads authoritative schedule state, explicitly reselects the current assignment on the original business date, preserves only the user's proposal fields, and clears the obsolete confirmation/version. A missing or no-longer-authorized target returns to selection safely. | `tests/e2e/scheduling.spec.ts` mobile conflict journey | Closed |
| QA-04: support UI exposed mutations under a READ_ONLY grant | Schedule mutations require effective `FULL` support mode. READ_ONLY support sees projections but not build, publish, override, grant or revoke controls; the server/database checks remain authoritative. | `tests/e2e/access-windows.spec.ts` rendered desktop/mobile support journey | Closed |
| Missing proof: exact historical recovery and evidence reconciliation | Recovery tooling now recognizes approved historical head 059 and preserves fail-closed head/scope/SHA checks. An exact historical 059 artifact was backed up, restored with the final candidate image, migrated through 061 and reconciled against authoritative evidence references. | Local disposable Docker/WSL recovery rehearsal detailed below | Closed |

## Requirements and invariants

The ticket maps to BM-009 and BM-010; P1-03, P1-04, P1-05, P1-06,
P1-15 and P1-21; and acceptance IDs AT-03, AT-05, AT-06, AT-07,
AT-22, AT-23 and AT-27. AM-01 and AM-03 remain applicable. The preserved
invariants are INV-01, INV-02, INV-04, INV-06 and INV-07.

The owner-approved Operations default in `docs/m0/11_AMENDMENT.md` remains
authoritative: active, date-effective employment can provide Operations
View/Create/Edit/Cancel defaults independently of schedules or coverage.
Coverage is bounded authority, schedules are planned work, and neither is a
physical-attendance assertion, automatic approval of unscheduled work, actual
time, earned pay or a payroll record.

## Implemented behavior

### Subject identity and employee self-list

Migration 061 adds `subject_membership_id` to
`bm_temporary_coverage_grant`, derives it from the authoritative tenant-scoped
employment relationship during the backfill, makes it non-null, and protects it
with a foreign key and a database trigger. Callers cannot forge or drift this
identity: inserts derive it, and inconsistent updates are rejected.

`bm_list_my_temporary_coverage_grants` resolves the session actor once and then
uses the direct tenant/subject index. It remains a minimal self-only projection;
it does not expose coworker coverage or grant management fields.

Natural-plan measurements (no `enable_seqscan` override):

| Measurement | Before unrelated growth | First page after growth | Later page after growth |
| --- | ---: | ---: | ---: |
| Planner nodes | Limit / Index Only Scan | Limit / Index Only Scan | Limit / Index Only Scan |
| Index | `temporary_coverage_subject_list_idx` | same | same |
| Root/max actual rows | 1 | 38 | 38 |
| Max loops | 2 | 2 | 2 |
| Rows removed by filter | 0 | 0 | 0 |
| Shared buffers | 3 | 39 | 35 |
| Sort input rows | 0 | 0 | 0 |

The fixture inserts 5,005 unrelated grants plus 301 selected-subject grants.
Cursor traversal uses page size 37 and proves exact ordering, no duplicate or
missing IDs, and retained selected-subject history across three employments.

### Replacement review and publish

`bm_review_schedule_replacement_impact` returns the dated overrides whose
effective behavior is affected by the proposed published replacement, including
their current effective state, proposed effective state, disposition and
immutable history references. The API exposes this as:

`GET /api/v1/locations/{locationId}/schedules/{scheduleId}/replacement-impact`

The publish request accepts:

- `reviewed_published_schedule_version`
- `acknowledged_override_ids`

When affected override IDs are nonempty, both an exact current version and the
exact affected ID set are mandatory. The reviewed version and the authoritative
schedule/version are rechecked under lock during publish. A supplied stale
version is rejected even when the current impact is empty. A publish with no
affected overrides remains compatible without review fields.

The owner UI presents before/after effective behavior and disposition, requires
explicit acknowledgement, and performs a fresh impact review immediately before
publish. The regression covers replacement with existing one-date overrides and
proves no silent deletion, mutation or orphaning of override/history rows.

### Conflict recovery and support projection

On an assignment override 409, the UI reloads the authoritative schedule,
reselects by the original business date and assignment identity, updates the
expected version, preserves replacement employee/time/note proposal fields, and
clears the prior confirmation. If the target disappeared or is no longer
authorized, it is not silently retargeted.

Support visibility is derived from effective grant mode. READ_ONLY may render
authorized read projections. FULL is required for Schedule build, publish,
single-date override, temporary coverage grant and revoke controls. Expired,
revoked, wrong-tenant, wrong-location and absent grants do not expose those
controls. Database and HTTP authorization is still the enforcement boundary.

The database concurrency regression sends parallel authenticated overrides
against the same authoritative assignment/version. It proves one winner and one
bounded state/version conflict, with no loser assignment, override, audit,
outbox or idempotency residue. It separately proves identical-payload replay,
changed-payload rejection and current-authority recheck after access loss.
Coverage revocation does not remove the independent active-assignment Operations
defaults for Safe Drop or payout entry.

## Schema, API, contract and events

Schema migration: `packages/database/migrations/061_schedule_coverage_qa_remediation.sql`.

Database API additions/changes:

- authoritative coverage `subject_membership_id`, maintenance trigger and
  `temporary_coverage_subject_list_idx`;
- `bm_review_schedule_replacement_impact`;
- `bm_publish_schedule_reviewed`, with direct application execution of the old
  unreviewed publish function revoked;
- typed database adapters for replacement impact and reviewed publish input.

HTTP/API additions are the replacement-impact GET route and the two optional
review fields on publish. Canonical and generated OpenAPI/JSON Schema artifacts
are synchronized. No event name, version, payload contract or event binding was
added or changed. Existing reference-only audit/outbox semantics remain intact.

Dependencies and lockfile are unchanged. No new configuration value or secret
is required.

## Migration integrity and preservation

| Artifact | SHA-256 |
| --- | --- |
| Protected migration 060 at R1 start and final | `c1a9fc3d740c4321f43529c456232a27646d9fa6a899356cf092420f24024bf0` |
| New migration 061 | `25fa61b494d644d0f5b904cb6f7c9ae543338ad9ff0337380c25861b45ce50eb` |

The migration suite verifies historical migrations 001–059 byte-for-byte
against the approved base and verifies migration 060 against the R1 starting
candidate. It exercises clean install, ordered replay, upgrades from the prior
head, and intentional failure on absent or ambiguous authoritative identity.
The preservation fixtures collectively retain tenant, location, employment,
schedule, published assignment, one-date override and history, temporary
coverage, time-log, daily-operation, evidence, audit, outbox and idempotency
facts while applying the new backfill and constraints.

The staging migration-head allowlists, backup manifest validator, release-record
validator, build wrapper and restore wrapper advance to 061 while retaining
approved historical identities. The restore dispatcher explicitly accepts the
approved 059 wrapper rather than pretending it is a current-head artifact.

## Exact historical recovery rehearsal

This was a local, synthetic, disposable rehearsal only. No staging, production,
third-party service, production credential or real business datum was used.

Runtime:

- WSL2 distribution: `BM-QA-R2-ExactRuntime`
- Docker Engine 29.8.1; Docker Compose v5.5.1
- PostgreSQL image 18.6
- task root: `/opt/laila26/p1-gap-02-r1`

Immutable inputs:

| Input | Identity |
| --- | --- |
| Approved historical source archive | commit `124b4afc778e971295e8b6e8675bf3dc94641dd6`, head 059, 59 migrations, archive SHA-256 `e009824385f01620abe97430f3bf26254d2b70062c1db06bcf153be44d6754db` |
| Final-candidate source archive | commit `ed4962080d7bd2d0eca715750bcfba072b62cf79`, head 061, archive SHA-256 `cbf6eb6cebdd6b55c9bc217ca645a9c3f351fb38d64aa54861d64ca161da817d` |
| Historical web / worker / ops images | `sha256:8d1fd4793c28f8fd105c5d3746592530eec12c0c88ccecc0aa33c2cab1e98638`; `sha256:b07f76d4a6e000da7da26205a160cfbfa084a7fde0a391c55f52b271f75a7d2c`; `sha256:e32abe1b9871ae31e0cef2d5e46850835ce21854e45a72d18bad7464976881bc` |
| Candidate web / worker / ops images | `sha256:18c69ee4b798fb350435fd5eeae608305360c4b155991bc8444e9aef752e31f4`; `sha256:39aedbb1e5a5f443d7951f975929cf374169dafb98d3acba5f3e3920c8e79d45`; `sha256:04e73cd5d6c7476ffd4291874cab84d0c594f7eb827aa98ef809a7c452300da5` |

The historical image created a database at exactly head 059. One synthetic
authoritative evidence row and its canonical object were added. The 47-byte
plaintext object SHA-256 was
`3d649e8c419c4e1cc7d7a602339d9a44cba9e2bbc723b0467eaab3add3823d43`.

Good encrypted backup set: `20261012T100613Z-124b4afc778e`.
Its authenticated plaintext evidence tree had SHA-256
`b4aa10c6acb6ef65a4826973fdf823b698208640f3bfa6854ab2a63099c0d31d`
and file count 1. The final candidate wrapper authenticated the set, verified
the exact historical release/head/count, restored it to a disposable database,
migrated through 061, and reconciled the recovered object with the authoritative
database reference. It emitted the success marker only after reconciliation and
removed the disposable database and plaintext.

Fail-closed cases were separately exercised:

- wrong source SHA: rejected with `Backup set does not match the historical release`;
- wrong declared environment/evidence scope: rejected with
  `Historical restore scope mismatch: BM_EVIDENCE_HOST_PATH`;
- wrong historical migration head 058: rejected before recovery;
- authenticated backup `20261012T100740Z-124b4afc778e` with the evidence object
  deliberately absent: rejected with
  `Restored evidence inventory does not match authoritative database references`.

The missing-object case emitted no success marker. After failure there was no
`laila26_restore_verify_*` database and the plaintext restore directory was
empty. The successful case had the same cleanup property.

Retained recovery evidence is task-local under
`/opt/laila26/p1-gap-02-r1`: immutable source archives/release records, image
digests, the task-local recovery identity and encrypted backup sets. The good
encrypted artifacts have SHA-256 values
`1ea902da307dd8c5b2bed9231724cbac84b8ecbad264e0e889562b87acf3a92c`
(database),
`ab90b10ccd1af63505f4ce35b604ff3b1f9a3cef4e170d2cc1b6a7bd20ed5f3a`
(manifest), and
`0ba937e43e52c2352932a5ea9cca70b9728b3081af27c9b505c72666b20e6549`
(evidence). Plaintext evidence, extracted sources, runtime credentials,
containers, task volumes, task networks and bound ports 18080/18443 were
removed. The recovery identity remains mode 0640, owned by root and group
10001. It is a task-local retained identity copied from the prior authorized QA
environment, not a newly generated production key.

## Validation evidence

Toolchain: Node 24.21.0, pnpm 12.3.4, native PostgreSQL 18.6. The local test
database used port 55453. The manual isolated configuration uses web port 3130;
the final browser wrapper used its own loopback server on port 3100.

| Command / proof | Result |
| --- | --- |
| `corepack pnpm env:check` | PASS |
| `corepack pnpm lint` | PASS, zero warnings |
| `corepack pnpm typecheck` | PASS, 9 workspaces |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 132 schema examples and 59 semantic examples |
| `corepack pnpm test:unit` | PASS, 48 files and 587 tests on the final candidate |
| Natural planner focused integration | PASS, 1/1 with the measurements above |
| Scheduling integration | PASS, 14/14 |
| BM-009 compatibility regression | PASS, 1/1 focused |
| Historical wrapper unit slice | PASS, 28/28 |
| Final affected integration aggregate | PASS, 3 files and 108/108 tests in 376.77 seconds |
| `corepack pnpm build` | PASS, all workspaces; Next.js produced 45 static pages including the replacement-impact route |
| Final affected browser aggregate | PASS, scheduling 3/3 plus access/coverage 1/1 in 36.2 seconds; outage database removal verified |

Exact final and focused commands:

```text
corepack pnpm env:check
corepack pnpm lint
corepack pnpm typecheck
corepack pnpm contracts:check
corepack pnpm test:unit
corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/migrations.test.ts tests/integration/access-windows-application.test.ts tests/integration/scheduling-application.test.ts
corepack pnpm exec vitest run --config vitest.integration.config.ts --no-file-parallelism tests/integration/access-windows-application.test.ts -t "applies temporary coverage scope and revocation on the next live decision" --disableConsoleIntercept
corepack pnpm build
corepack pnpm test:e2e -- tests/e2e/scheduling.spec.ts tests/e2e/access-windows.spec.ts
corepack pnpm dev:infra:stop
git diff --check
```

Independent evidence lives in
`tests/integration/access-windows-application.test.ts` (natural planner,
coverage behavior, parallel conflict and no-residue assertions),
`tests/integration/scheduling-application.test.ts` (replacement review,
publish and retained override/history), `tests/integration/migrations.test.ts`
(clean/replay/populated upgrade/failure/ACL/RLS preservation),
`tests/e2e/scheduling.spec.ts` (FULL/READ_ONLY support, owner replacement and
conflict journeys), `tests/e2e/access-windows.spec.ts` (coverage and personal
projection desktop/mobile journey), and
`tests/unit/historical-restore-wrapper.test.ts` (strict historical dispatcher
and rejection contract). The genuine recovery artifacts are retained only in
the task-local WSL path documented above.

The initial combined affected integration run passed 107 of 108 tests; its only
failure was the expected current migration count still reading 60 after adding
061. That assertion was corrected and the final aggregate passed 108/108. Early
browser runs found strict-locator ambiguities in repeated rendered content;
selectors were narrowed and the full affected aggregate then passed 4/4 without
increasing timeouts or retries.

Setup-only rehearsal failures are distinct from product results: the host lacked
an `age-keygen` executable, a Windows-linked WSL worktree could not be archived
inside WSL, the first backup directory ownership was too restrictive, and the
first synthetic evidence key violated the canonical-key constraint. Each was
corrected within the task-local environment; failed transactions/incomplete
sets were verified absent before the successful runs.

## Local synthetic startup and walkthrough

The repository fixture remains the reproducible manual path. It uses synthetic
data and the local OTP capture adapter only:

1. Run `corepack pnpm env:check`, `corepack pnpm dev:infra`,
   `corepack pnpm db:migrate`, and
   `corepack pnpm db:seed:schedule-coverage-review`.
2. Start the isolated app with `corepack pnpm dev`; use the configured local web
   port (3130 in this rehearsal). Read the capture token from the ignored local
   `.env`; do not commit or paste it into evidence.
3. Request and inspect OTPs through the local capture endpoint only. The fixture
   provides owner, delegated manager and employee identities documented by the
   seed command. Browser automation provisions separate READ_ONLY/FULL support
   identities and wrong-location/revoked controls.
4. As owner, review a replacement's dated-override impact, acknowledge the exact
   set, publish, then inspect retained override/history. Exercise Change This
   Shift and the 409 refresh/reselection path.
5. As manager, verify only delegated location/actions appear and create/revoke a
   bounded temporary coverage grant within the delegation ceiling.
6. As employee, verify only own effective shifts and minimal self coverage are
   visible; confirm coworker/management browsing and mutation controls are absent.
7. As READ_ONLY support, verify projections render but all schedule/coverage
   mutations are absent. As FULL support, verify only granted tenant/location
   controls appear. Expired/revoked/wrong-location grants fail closed.

The rendered desktop and 390-pixel mobile journeys are automated in
`tests/e2e/access-windows.spec.ts` and `tests/e2e/scheduling.spec.ts`; the
database-side authorization and concurrency proof is in the corresponding
integration suites.

## Rollback, cleanup and outstanding risks

Migration 061 is additive but deliberately forward-only in normal operations.
Rolling application code back while retaining 061 is safe for reads, but the
old direct publish function remains revoked for the application role. A schema
rollback would require an explicit reviewed migration and must preserve the
denormalized identity/history before dropping constraints or functions.

Recovery rehearsal resources were removed as described above. The local native
PostgreSQL server is stopped and port 55453 is closed; its isolated `bm_test`
database is retained on disk for repeatable local validation. The E2E outage
database was deleted and its absence verified. No task recovery container,
volume or network remains, and ports 18080/18443 and local app/worker ports
3100–3102 and 3130–3131 are closed. The two authenticated encrypted recovery
sets and task-local age identity are retained in the WSL evidence root;
plaintext restore/evidence directories, extracted source trees and runtime
credential files are absent. Repository-generated private evidence is excluded
from version control and absent.

Outstanding risk is limited to the normal pre-merge independent QA requirement:
the local synthetic proof does not constitute staging or production evidence.
Lead/QA approval is required before merge, and human approval is required before
any production release. The next dependency-ready task is independent QA review
of this R1 closure and, only after approval, controlled merge/release planning.
Weekly workforce comparison remains the next separate product ticket and is not
part of this remediation.

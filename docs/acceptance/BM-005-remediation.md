# BM-005 — first remediation evidence

All six reported findings are addressed and the final local `pnpm check` passed.
This is Foundation implementation evidence, not independent QA approval to merge.
Only BM-005 remediation was performed. Re-review of BM-005 is the next action.

## Revision and file manifest

Branch: `codex/m1-foundation`. Starting SHA:
`4236f3af75a28f1a2acc9c760c82041e2be87805` (confirmed clean before edits).
Original M0/main: `2e6eeefbfaf8ed4bf86e00648d166ba6b91e4fc9`.
Tested implementation SHA: `d22c392e6806af2cc7906f5daf96e6bb2d423dda`.
The final documentation commit includes this report; its SHA is given in the
task's final handoff and can be obtained with `git log -1 --format=%H`.

| Commit | Change |
|---|---|
| `b7803e835781b734b0cae3cc58e33a3d72f0ca5e` | Align location types and authoritative counter scope |
| `40af461b0bb47bd576380c796ccd91d8e21384bf` | Reject non-string authoritative money input |
| `250083a43c3615eebdc4079f410d18889205a5de` | Quarantine poison events, bounded retries, explicit processing readiness, regression tests |
| `d22c392e6806af2cc7906f5daf96e6bb2d423dda` | Restore peer-compatible full frontend lint |
| Final documentation commit | This evidence report and updated foundation runbook |

Changed files (25; paths relative to repository root):

```text
.env.example
.gitattributes
apps/web/package.json
apps/worker/src/config.ts
apps/worker/src/runtime.ts
apps/worker/src/server.ts
docs/acceptance/BM-005-remediation.md
docs/engineering/BM-005-foundation.md
eslint.config.mjs
package.json
packages/database/migrations/003_location_contract.sql
packages/database/migrations/004_delivery_lifecycle.sql
packages/database/src/foundation.ts
packages/database/src/worker.ts
packages/domain/src/money.ts
pnpm-lock.yaml
scripts/test-e2e.mjs
scripts/validate-env.mjs
scripts/verify-lint-config.mjs
tests/e2e/health.spec.ts
tests/integration/foundation.test.ts
tests/integration/migrations.test.ts
tests/integration/remediation.test.ts
tests/unit/money.test.ts
tests/unit/worker-config.test.ts
```

Local ignored `.env` now explicitly selects disabled worker mode. Local test
schemas were reset as authorized; fixture history was discarded. Generated build,
test and checkout evidence under ignored paths is not an additional source change.

## Findings and executed acceptance evidence

| Finding | Fix | Executed result |
|---|---|---|
| QA-01 HIGH | Forward 003 validates exactly `gas_station` and `restaurant`; runtime input types, validation and fixtures agree. No semantic mapping. | Both values stored. All four legacy values rejected by SQL and runtime input. Three migration tests passed: clean apply/replay; legacy refusal plus actual reset; legacy queue upgrade. |
| QA-02 MEDIUM | ESLint 9.39.1, Next config 16.3.4 at root, strict TS plus actual core-web-vitals/React/hooks/import/accessibility config. Exact direct pins and strict peers preserved. | Strict install and frozen install passed. Actual lint probe produced all six required rule diagnostics, then repository lint completed with zero warnings and no plugin crash. Aggregate check passed. |
| QA-03 MEDIUM | Lock tenant-owned persisted counter, reject differing supplied location, constrain update by location, derive audit/outbox location from `RETURNING location_id`; database trigger rejects identity/location movement. | Patched-code negative integration test created A1 counter and A2 location; A2 mutation failed with unchanged value/version and no added audit, outbox, delivery or idempotency success. A1 using the rejected key then succeeded and replayed once. |
| QA-04 MEDIUM | Reject non-string amounts before regex parsing. Read source once and retain only that validated string. BigInt arithmetic over validated digits stays exact. | 29 money unit cases passed. Both helpers reject Number (including unsafe large value), bigint, booleans, null, undefined, object, array, boxed string and coercible object. Both helpers round `1.005` to `1.01`, `-1.005` to `-1.01`; `9007199254740993.01` stays exact as a string. |
| QA-05 MEDIUM | Forward 004 adds retry/quarantine lifecycle and retry fields. Unsupported types/schema versions quarantine. SQL handler failures roll back to savepoint and schedule bounded retries. | Poison event quarantined at attempt 1; following valid event processed; three further polls remained idle. SQL fault after a partial effect left zero effects; retry delays advanced 1/2 seconds and attempt 3 quarantined. Valid work progressed between retries. Recovery/replay retained one consumer effect and visible prior failure. |
| QA-06 MEDIUM | Mandatory explicit enable flag. Enabled scope/config validation before listener; readiness verifies tenant through runtime RLS. Disabled mode creates no processing pool/timer. | 17 config unit cases, three actual HTTP integration cases, and enabled/disabled/missing-scope E2E checks passed. Enabled worker consumed a real local job. Disabled worker consumed none, including explicit poll calls and elapsed timer intervals. |

Requirements: P1-02 and P1-21; INV-01 (tenant scope), INV-03 (exact values),
INV-04 (atomic revision/audit/outbox/concurrency), INV-06 (attribution);
AT-01, AT-27, MX-01 and MX-02 within BM-005's foundation boundary. No claim is made
that later authentication, business workflow or production acceptance is complete.

## Migration and rollback record

001/002 were already applied; neither file was edited or renormalized. Their
original local SHA-256 values were respectively
`b69a3329bd675d4dc2724ee189aef700074fc4a719e8faff0a45cac971b9ba7b` and
`b60e4873c3762378ab1ff2edf069a9486e53d39da3c69979c961bfb059b5789f`.

The first inventory query, although run as migration owner, was filtered by FORCE
RLS and did not prove empty databases. Development migration succeeded. Test
migration refused legacy rows as designed. An owner inspection under a DDL lock,
with temporary NO FORCE inside a transaction followed by ROLLBACK, found eight
`store` rows, all labeled Synthetic. `pnpm db:reset:test` then succeeded and applied
001–004; `pnpm db:migrate:test` replayed unchanged checksums. No development or
customer data was reset. The negative migration test independently repeats all
four ambiguous labels in a disposable `bm005_<uuid>_test` database, verifies
refusal preserves rows and migration history, then executes `reset-test.mjs`.

004 converts historical unsupported `failed` deliveries to `quarantined`, retaining
attempt count and error. Its cross-tenant correction is performed by the owner
under the migration DDL lock, restoring FORCE RLS before commit. The migration
test verifies conversion in both tenants and restored FORCE RLS.

New migrations use LF attributes to preserve checksums on Windows checkout. The
actual `git checkout-index` export matched working files byte-for-byte:

| Migration | SHA-256 |
|---|---|
| 003 | `f7bf833479758e0038e60fd113b9711df500d2715efb7562ba82ec581529151a` |
| 004 | `306baf3e2c206679ae58387d1bab5ea573883b31b14227a18168f8f7ef122835` |

Public business OpenAPI and event contracts did not change. Internal TypeScript
worker results now distinguish `retryable` and `quarantined`; the existing internal
foundation event remains unchanged. Worker health adds explicit processing status.
Schema additions and configuration details are documented in
[the runbook](../engineering/BM-005-foundation.md).

Do not roll old worker code onto migration 004 or restore legacy fixture values
after 003. A production rollback requires a separately reviewed compatible schema
plan. Disposable local tests may reset/reapply a reviewed branch, losing fixture
history. No production migration or deployment was run.

## Actual command ledger

PowerShell working directory was `D:\business-management`. Package commands used
the existing pinned runtime by prepending
`D:\business-management\.local\node-v24.21.0-win-x64` to PATH. Default shell
resolution initially reported Node 24.20.0 / pnpm 11.19.0; the pinned executables
reported Node 24.21.0 / pnpm 12.3.4. No runtime pin was weakened.

Repeated commands are grouped below, with unsuccessful attempts preserved.

| Command actually executed | Result |
|---|---|
| `git branch --show-current` | PASS: requested branch |
| `git rev-parse HEAD` | PASS: requested starting SHA; final SHA captured in final handoff |
| `git status`; `git status --short` | PASS: clean initially; scoped edits during work; final clean state checked after documentation commit |
| `git log --oneline --decorate --max-count=8` | PASS: expected implementation and M0 history |
| `node --version`; `pnpm --version` | PASS: runtime inspection, then pinned versions after PATH adjustment |
| `pnpm view eslint@9.39.1 version engines --json` | First attempt FAILED under restricted networking; elevated retry PASS with exact version and compatible engines |
| `pnpm dev:infra` | First attempt FAILED: sandbox Windows restricted-token error in pg_ctl. Elevated retry PASS: local Docker PostgreSQL container started |
| `pnpm install --strict-peer-dependencies` | PASS, ESLint 9.39.1 installed; deprecation warning recorded |
| `pnpm install --frozen-lockfile` | First attempt FAILED with Windows access denied during module cleanup; elevated retry PASS, lockfile up to date, resolution skipped |
| `pnpm db:migrate` | PASS: 001/002 unchanged, 003/004 applied to development |
| `pnpm db:migrate:test` | First attempt FAILED deliberately on eight legacy fixtures. After authorized reset PASS: all four unchanged |
| `pnpm db:reset:test` | PASS: dropped only validated local test BM schemas and applied 001–004 |
| `pnpm lint` | Initial new probe FAILED because it expected import/no-duplicates, which Next does not enable. Corrected to the intended import/no-anonymous-default-export; subsequent full probe and lint PASS, including aggregate check |
| `pnpm typecheck` | PASS for all packages/apps, standalone and aggregate |
| `pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples (51 valid, 29 expected invalid) |
| `pnpm test:unit` | PASS: 46 tests, standalone and aggregate |
| `pnpm test:integration` | First run: 28 passed, two new assertions failed because cleared runtime role cannot access bm schema functions. Corrected assertions check session settings directly and test DDL under bm_app. Next run: 30 assertions passed but command exited 1 during overlapping failed module cleanup. After repaired install standalone PASS (30); final aggregate PASS (31 after adding concurrent-version regression) |
| `pnpm build` | PASS: all package builds and Next production build, standalone and aggregate |
| `pnpm test:e2e` | PASS: five tests, standalone and aggregate; child services stopped afterward |
| `pnpm check` | PASS exit 0: environment, actual lint, typecheck, contracts, 46 unit, 31 integration, build and five E2E tests |
| `git diff --check`; `git diff --cached --check` | PASS at review/commit boundaries; final check also run |
| `git diff --stat`; `git diff --numstat -- docs/m0 packages/database/migrations/001_foundation_identity.sql packages/database/migrations/002_mutation_primitives.sql` | PASS; protected paths had no diff |
| `git diff 4236f3af75a28f1a2acc9c760c82041e2be87805..HEAD --name-only`; scoped/full diff reads | PASS; only manifest files; remediation source, tests, config and lock changes reviewed |
| `git config --get core.autocrlf`; `git check-attr text eol -- <003/004 paths>` | PASS: autocrlf=true; corrective migration attributes explicitly LF |
| `git checkout-index --prefix=D:/business-management/.local/bm005-checkout-evidence/ -- packages/database/migrations/003_location_contract.sql packages/database/migrations/004_delivery_lifecycle.sql`; `Get-FileHash` on originals/exports | PASS: both byte hashes matched |
| `git add <scoped files>`; `git apply --cached .local/bm005-location-fixture.patch`; `git commit -m <listed messages>` | PASS: coherent local commits; fixture-only hunk separated from worker test changes |
| `git log --format='%H %s' --max-count=4`; `git rev-parse main` | PASS: recorded implementation commits; main unchanged at M0 |
| `git diff 4236f3af75a28f1a2acc9c760c82041e2be87805..HEAD --stat`; `git log --oneline --decorate --max-count=15` | Final handoff review commands; output checked after documentation commit |

Read/inspection commands were `Get-Content` on the attached request, AGENTS.md,
README, scope, M0 documents, BM-005 runbook, manifests/configs and relevant source,
migrations and tests; `rg --files` on docs/m0/apps/packages/tests/scripts;
`rg -n` for location types, money/Number paths, worker settings/states and lockfile
peer ranges; `Get-ChildItem` for local runtime and compose inventory;
`Get-Command pnpm`; installed-package peer metadata reads; and `Get-Item` for Chrome
version. These reads succeeded except two corrected path probes (`docker-compose.yml`
does not exist; the file is `compose.yaml`, and a Windows literal glob in an rg
path failed before directory-based search succeeded). An initial Node package
metadata probe failed on the unexported eslint-config-next/package.json subpath;
direct installed manifest/lockfile reads supplied the peer evidence. A web registry
open also failed; registry metadata came from the successful pnpm query.

Inline `node --input-type=module` inspections queried migration names/checksums,
synthetic location type counts and PostgreSQL version through local URLs only.
The first count was RLS-filtered; the corrected transactional owner inventory is
described above. All completed query commands exited 0. Source/test/report writes
used apply_patch or PowerShell single-quoted here-strings with UTF-8 WriteAllText;
one multi-operation patch was rejected by the patch tool before mutation, then
applied through supported separate operations. No shell command sent messages,
pushed Git, merged a branch or touched a production service.

## Regression, browser and dependency results

| Required regression | Result |
|---|---|
| Both-direction tenant read/write isolation | PASS, existing real database tests retained |
| Missing tenant context | PASS, no rows and rejected writes |
| Pool tenant/role cleanup | PASS after commit and rollback on verified same backend PID; next bm_app transaction without scope sees zero rows |
| Runtime versus migrator | PASS, no superuser/createdb/createrole/BYPASSRLS; runtime cannot read migration history or change RLS; migration owner performs isolated schema tests |
| Audit/outbox immutability | PASS, original mutation/deletion denial tests retained |
| Transactional rollback | PASS, no partial counter/audit/outbox/delivery/idempotency side effects |
| Same-key concurrency and changed payload | PASS, one result/effect and conflict on changed request |
| Tenant-separated idempotency | PASS with identical actor/key across separate tenants |
| Optimistic concurrency | PASS, stale version denied and exactly one of two simultaneous corrections succeeds; no extra side effects |
| Money, consumer replay, poison fairness and config | PASS as detailed above |
| Contract drift | PASS; frozen docs and generated copies unchanged |

Browser: installed Google Chrome 152.0.7977.83, Playwright 1.63.0, headless desktop
channel, default viewport. Real page rendering plus HTTP assertions passed; no
mobile, accessibility audit, production load or business-flow coverage is claimed.
Database version was queried directly: PostgreSQL 18.6 (Debian 18.6-1.pgdg12+2),
Linux x86_64, accessed only through the local test connection.
Web `/api/health` and `/api/ready`: 200 alive / 200 ready. Enabled worker `/health`
and `/ready`: 200 alive / 200 ready with processing=ready. Disabled worker:
200 alive / 503 disabled with processing=disabled. Missing enabled tenant config:
startup exit 1 before listener. A nonexistent configured tenant returns 503 in the
HTTP integration test. Test services were shut down; local PostgreSQL remains
available for QA.

The intended lint config now executes; its probe is part of every `pnpm lint` and
`pnpm check`. Installed peer ranges were inspected before selecting ESLint 9.39.1:
Next >=9, React through ^9.7, import/jsx-a11y through ^9, hooks/TS-ESLint include ^9.
TS-ESLint accepts TypeScript 6.0.3. Strict peer enforcement and exact direct pins
remain. Lockfile changes are the ESLint dependency graph, relocation of Next lint
config to root, associated peer snapshots and deduplication of hooks' Zod to the
already pinned 4.6.2. Frozen install passed. ESLint 9.39.1 is registry-deprecated
and unsupported; this is a remaining tooling maintenance risk to review when the
intended plugins support a newer major. No passing install is presented as a
security audit or a fresh separate-checkout installation test.

## Limits, deviations and completion confirmations

No scope deviation: no later workflow, frozen contract edit, deployment, push or
merge. Execution adjustments were the authorized test reset, elevated local
infrastructure/package/Git operations, and corrective migration line-ending
attributes. One install was mistakenly overlapped with validation and hit Windows
module cleanup permissions; install was repaired sequentially and all gates were
rerun successfully. No existing passing security assertion was removed or weakened.
New test assertion mistakes and the intended lint-probe correction are recorded
above. The reported vulnerable mutation was verified by code inspection; negative
tests exercise the patched local implementation.

The worker is deliberately a bounded foundation consumer: one configured tenant,
transactional local effects, three default attempts, visible terminal failures.
It is not a production external-delivery queue or an authentication implementation.
Connection/commit outages cannot persist attempts while the database is unavailable.
Idle polling retains last worker failure until successful processing or restart;
delivery failure details remain persisted. The declared runtime config validates
shape; database/tenant availability is checked by readiness. Production recovery,
identity, uploads, business workflows and real integrations remain unimplemented
at their later gates.

BM-006 was NOT started. BM-007 was NOT started. BM-008 was NOT started. Nothing was
merged to main. Frozen M0 files were not modified. Migrations 001/002 were not
modified. No commit was squashed or pushed. Final git status is checked after the
documentation commit and reported in the task handoff. No known local gate failure
remains; independent QA/Lead approval is still required before merge. The next
dependency-ready activity is BM-005 re-review, not a new ticket. BM-006 remains the
next ticket only after approval and a separate instruction.

# BM-008 Foundation acceptance evidence

Date: 2026-09-14

Branch: `codex/m1-evidence-foundation`

Base: `99f0c8fb866821faca339244e337680436684932`

Status: implementation and local acceptance gates pass; Lead/QA approval is still required before merge, and human approval is required before any production release.

## Accepted evidence

| Area | Result |
| --- | --- |
| Forward migration | PASS: clean 001-021, exact 001-018 preservation, seeded 001-018 and earlier upgrades without reset, unchanged replay/checksum enforcement |
| Intake | PASS: authorized creation, immutable exact declaration, no intake event, same-command replay and changed-command conflict |
| Content | PASS: exact declaration digest/size, canonical immutable version, monotonic head, lifecycle/audit/internal outbox/delivery/operation/idempotency in one transaction |
| Isolation/RLS | PASS: cross-tenant and ungranted actor/admin denial, exact manager scope, FORCE RLS, command-only DML |
| Support | PASS: exact READ_ONLY reads with transaction-level mutation denial; exact FULL scope/action/field mutation; expired/revoked denial; actual actor/grant audit attribution |
| Real verification | PASS: closed fixed event/job, mediated claim, capability/lease recheck, clean/missing/hash/type outcomes, retry/terminal behavior, duplicate-delivery convergence |
| Reconciliation | PASS: tenant-local duplicate candidates and bounded immutable orphan marker deriving unlinked/linked/conflict without runtime deletion |
| ACL/confidentiality | PASS: worker zero table/sequence ACL, application delivery-token denial, no raw queue/effect/evidence DML |
| Regression | PASS: BM-005, BM-006, BM-007, and complete MG-02 R1-R5 integration/browser suites |

## Final command ledger

| Command | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | PASS on scoped host retry: lockfile current, 0 downloads, no dependency/lockfile change |
| `corepack pnpm env:check` | PASS: isolated development environment valid; worker explicitly disabled |
| `corepack pnpm dev:infra` | PASS on scoped host retry: worktree PostgreSQL 18.6 at loopback port 55440; data retained |
| `corepack pnpm db:init:local` | PASS: six dedicated migration/application/worker/test role URLs initialized idempotently |
| `corepack pnpm db:migrate` | PASS: isolated `bm_dev` rebuilt clean through 021; second exact invocation reports 001-021 unchanged |
| `corepack pnpm db:migrate:test` | PASS: 001-021 unchanged |
| `corepack pnpm lint` | PASS: zero warnings and intended configuration diagnostics |
| `corepack pnpm typecheck` | PASS: all workspace applications/packages |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples (51 valid, 29 expected invalid) |
| `corepack pnpm test:unit` | PASS final standalone: 8 files, 130 tests |
| `corepack pnpm test:integration` | PASS in final aggregate: 9 files, 164 tests |
| `corepack pnpm build` | PASS: packages, worker, and optimized Next.js build |
| `corepack pnpm test:e2e` | PASS: 8 Chromium tests |
| focused Foundation suite | PASS final standalone: 1 file, 20 tests |
| focused migration/evidence regression | PASS: 3 files, 86 tests before the final added retry case |
| `corepack pnpm check` | PASS in one final aggregate: lint/type/contracts, 130 unit tests, 164 integration tests, build, and 8 Chromium tests |
| `git diff --check` | PASS |

The disposable test database was explicitly reset when draft migration checksums changed. The retained development database was verified as exactly `bm_dev` on `127.0.0.1:55440` before only that isolated database was recreated for a canonical clean migration. No shared, BM-008, MG-02 QA, production, or third-party database was used.

## Development failures retained

- The first final frozen install hit a Windows access-denied lock while replacing local package links. The identical scoped host retry passed with the frozen lockfile, reused local packages, and downloaded nothing.
- A first required infrastructure replay inside the restricted process boundary could connect to PostgreSQL but could not inspect the host-owned postmaster, so `pg_ctl status` failed. The scoped host invocation passed and confirmed PostgreSQL 18.6.
- One full unit run timed out at 20 seconds while importing the unchanged BM-007 deployed-origin fail-closed test after concurrent static checks. Its focused rerun passed 10/10 in about 2 seconds and the complete standalone suite then passed 130/130 without changing the test or timeout.
- Early focused SQL runs exposed missing executor context grants, row-lock privileges, one duplicate-fixture collision, and the owner-permission upgrade backfill reading a FORCE-RLS membership table. The SQL/fixtures were corrected; no production constraint or existing test was weakened. Final focused and full results are recorded above.

## Security and release review

Only synthetic local identities, metadata, and database records were used. No raw bytes, public object URL, filesystem path, storage credential, auth token, lease capability, tenant authority, arbitrary handler, or secret is stored in the internal event/job payload or audit/outbox details. SQL routines use fixed search paths and schema-qualified static SQL; no dynamic SQL or generic state setter was added. The frozen public contracts and dependency lockfile are unchanged.

Nothing was pushed, merged, deployed, provisioned as a paid/production service, or sent to an external account. BM-008 application work, BM-009, employee scheduling, operational modules, and production storage remain untouched.

The remaining release dependency is Lead/QA approval and merge of this Foundation prerequisite. BM-008 may resume exactly as described in `docs/engineering/BM-008-foundation-handoff.md`; employee evidence stays blocked on BM-009 rather than this safe owner/partner/authorized-manager database path.

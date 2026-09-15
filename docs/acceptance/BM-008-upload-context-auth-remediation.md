# BM-008 upload-context authenticated-authority acceptance evidence

Date: 2026-09-15

Task: BM-008 Foundation remediation for `BMF-UC-QA-001`,
`BMF-UC-QA-002`, and `BMF-UC-QA-003`

Branch: `codex/bm008-upload-context-foundation`

Starting SHA: `2d28bb2d38bdd49d7beb3728373d130a245a86b5`

Status: implementation and all local gates pass. Independent QA/Lead approval
is still required before merge; human approval is required before release.

## Security and behavior evidence

| Area | Result |
| --- | --- |
| Authenticated authority | PASS: active Better Auth session UUID resolves one active principal; expiry, deletion/revocation, and disabled identity deny |
| Actor substitution | PASS: unassigned Session A remains denied after forging owner actor and tenant GUCs; genuine owner session succeeds |
| Cross-tenant substitution | PASS: Tenant A Session A remains denied for a real Tenant B evidence UUID after forging Tenant B and Owner B GUCs; genuine Tenant B owner session succeeds |
| Membership revocation | PASS: a still-existing, unexpired manager session denies on the first call after membership revocation |
| Direct business roles | PASS: primary owner, partner, and exact-location delegated manager allow; no-create manager, wrong-location manager, employee, and unassigned deny |
| Support binding | PASS: exact active Admin A + Grant A `FULL` allows; Admin A + Admin B grant and owner + support grant deny |
| Support scope | PASS: `READ_ONLY`, wrong location, wrong action, wrong field, expired, revoked, and inactive-platform-admin cases deny |
| Support time | PASS: database-time interval is half-open: before start denies, exact start allows, one microsecond before end allows, exact end denies |
| GUC irrelevance | PASS: forged actor, tenant, and support GUCs have zero effect; the new function definition contains no authority-GUC reference |
| Legacy bypass | PASS: `bm_app` EXECUTE is revoked from migration 025's one-argument function and a direct old-signature call is denied |
| Unknown sensitivity | PASS: create-authorized session receives upload context while ordinary evidence/declaration view returns zero rows for the same record |
| Projection | PASS: exact eight approved fields; no session/token, actor, tenant, location, sensitivity, timestamp, storage, capability, queue, support, or audit value |
| Lifecycle/corruption | PASS: valid awaiting-content, quarantined, clean, and rejected behavior; missing declaration, hidden version, metadata-version inconsistency, and declaration/head mismatch fail closed |
| Constraint proofs | PASS: deferred current-head FK rejects a nonexistent version (`23503`); lifecycle/head check rejects clean-without-head (`23514`) |
| Side effects | PASS: repeated calls return the same projection and preserve evidence/declaration/version/operation/audit/outbox/delivery/job/marker/idempotency state |
| Raw ACL | PASS: no new `bm_app` evidence mutation ACL or raw session SELECT; `bm_worker` retains zero `bm` table/sequence ACL and no session lookup ACL |
| Definer owner | PASS: existing `bm_queue_executor`; NOLOGIN, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOINHERIT, NOBYPASSRLS; fixed `search_path=pg_catalog` |
| Capability confidentiality | PASS: no worker capability, lease, queue, storage identity, session secret, or bearer token is selected or returned |
| BM-008 compatibility | PASS: paused SHA already exposes `current.session.session.id` server-side; only the later caller substitution is needed |
| Migration | PASS: fresh 001-026, exact 001-025 upgrade, unchanged replay/checksum, no data rewrite, and byte-identical migrations 001-025 |

## Test and command ledger

| Command | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | PASS on scoped retry: supply-chain policy and frozen lockfile valid; already up to date; no lockfile change |
| `corepack pnpm env:check` | PASS: development environment valid; worker explicitly disabled |
| `corepack pnpm dev:infra` | PASS on scoped retry: isolated local PostgreSQL started; data retained |
| `corepack pnpm db:init:local` | PASS on scoped retry: local roles/databases valid; data retained |
| `corepack pnpm db:migrate` | PASS: 001-025 unchanged; 026 applied, then unchanged on replay |
| `corepack pnpm db:migrate:test` | PASS: 001-026 unchanged after initial 026 application |
| focused upload-context | PASS: 1 file, 44 tests |
| focused migrations | PASS: 1 file, 28 tests |
| ignored developer probe | PASS: 10 adversarial checks; probe removed afterward |
| `corepack pnpm lint` | PASS: zero warnings |
| `corepack pnpm typecheck` | PASS: all packages/apps |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples |
| `corepack pnpm test:unit` | PASS: 8 files, 131 tests |
| `corepack pnpm test:integration` | PASS: 10 files, 238 tests |
| `corepack pnpm build` | PASS: packages, worker, optimized Next.js build |
| `corepack pnpm test:e2e` | PASS: 8 Chromium tests |
| `corepack pnpm check` | PASS: complete aggregate gate, including 131 unit, 238 integration, build, and 8 E2E |
| `git diff --check` | PASS |

The restricted-process install could not replace Windows package links, and
the restricted-process infrastructure/init checks could not manage the native
PostgreSQL process. Identical scoped host retries passed. The first draft of
migration 026 had a PL/pgSQL conditional parse error; it was corrected before
application, and both final focused suites passed. No production or third-party
system was used.

## Release boundary

Only synthetic local identities, sessions, grants, evidence metadata, and test
content were used. No session token or secret is logged or returned by the new
capability. No application route, upload/storage/worker implementation, public
contract, or external account changed. BM-008 application code remains paused
and unchanged; BM-009 was not started. Nothing was pushed, merged, deployed, or
sent externally.

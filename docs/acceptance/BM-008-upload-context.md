# BM-008 create-authorized upload-context acceptance evidence

> Historical failed evidence: independent QA invalidated the actor/tenant GUC
> authority described below. Current acceptance evidence is
> `BM-008-upload-context-auth-remediation.md`; migration 026 revokes the legacy
> application capability. This record is retained for audit history only.

Date: 2026-09-15

Task: BM-008 final Foundation upload-context prerequisite

Branch: `codex/bm008-upload-context-foundation`

Base: `433f4fc462a7dd9c0ce8ddcdde6f36d0606492da`

Status: implementation and local acceptance gates pass. Lead/QA approval is
required before merge and human approval is required before release.

## Accepted behavior

| Area | Result |
| --- | --- |
| Create authority | PASS: owner, partner, and exact-location delegated manager allow; manager without create/wrong location, employee, unassigned, and inactive identity deny |
| Support | PASS: platform administrator alone and READ_ONLY deny; FULL requires the exact active approved tenant/location/evidence/create/evidence-field scope; wrong location/action/field, expired, and revoked grants deny |
| Database-time window | PASS: before start denies, exact start allows, one microsecond before end allows, and exact end denies in one database-clock statement |
| Unknown sensitivity | PASS: create-authorized upload context succeeds while ordinary evidence/declaration view for the same row returns no rows |
| IDOR | PASS: valid foreign-tenant UUID and random UUID both return null; valid same-tenant unauthorized-location evidence returns null |
| Projection | PASS: exact eight approved fields; no tenant/location/evidence echo, sensitivity, storage/provider/path, credential, bytes, capability/lease, queue, support, or audit internals |
| Lifecycle/replay | PASS: awaiting content advertises only version 1; quarantined/clean heads are replay-only; rejected/inconsistent state fails closed |
| Side effects | PASS: repeated calls preserve complete evidence/declaration/version/operation/audit/outbox/delivery/job/marker/idempotency snapshots |
| ACL/ownership | PASS: bm_app table ACL is unchanged, unknown-view RLS remains effective, bm_worker retains zero table/sequence ACL, and function owner/search path/EXECUTE grants match the reviewed command pattern |
| Migration | PASS: clean 001→025, exact seeded 001–024→025 without row or ACL rewrite, unchanged replay/checksums, and 001–024 byte identity from base |
| Compatibility | PASS: all values referenced by paused SHA `9fa7b62299ef6ef64378c3bf5a88e1565b7da640` are supplied or safely derived from authenticated policy/input; no application branch was modified |
| Regression | PASS: BM-007 auth/access, MG-02 queue/capability, and Foundation 019–024 suites pass in the 221-test integration aggregate |

An explicit inactive support grant is rejected during policy-transaction setup,
before the projection executes; an active but wrong-scope support grant reaches
the projection and returns null. Both paths deny, and neither grants evidence
metadata access.

## Exact API surface

`getEvidenceUploadContext(pool, { tenantId, actorId, supportGrantId?, evidenceId })`
returns `EvidenceUploadContext | null`. The return has exactly
`metadataVersion`, `currentObjectVersion`, `nextObjectVersion`, `purpose`,
`originalFilename`, `declaredMediaType`, `declaredByteSize`, and
`declaredChecksumSha256`. Null means missing, inaccessible, or lifecycle-
ineligible. Database/context failures reject the promise.

The SQL authority action is `evidence/create`, never `evidence/view`. The exact
field is `evidence`; the existing authority contract has no separate purpose
grant. Purpose remains immutable authoritative input to content inspection.

## Final command ledger

| Command | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | PASS on scoped host retry: supply-chain policy and frozen lockfile valid, 0 downloads, no lockfile change |
| `corepack pnpm env:check` | PASS: isolated development environment valid; worker explicitly disabled |
| `corepack pnpm dev:infra` | PASS on scoped host retry: isolated native PostgreSQL at loopback port 55445 |
| `corepack pnpm db:init:local` | PASS on scoped host invocation: dedicated migration/runtime/worker roles initialized |
| `corepack pnpm db:migrate` | PASS final clean database: migrations 001–025 applied |
| `corepack pnpm db:migrate:test` | PASS final clean test database: migrations 001–025 applied; aggregate replay reported all unchanged |
| `corepack pnpm lint` | PASS: zero warnings and intended configuration diagnostics |
| `corepack pnpm typecheck` | PASS: every package/application |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 80 examples (51 valid, 29 expected invalid) |
| `corepack pnpm test:unit` | PASS final standalone and aggregate: 8 files, 131 tests |
| focused upload-context suite | PASS final standalone: 1 file, 28 tests |
| focused migration suite | PASS final standalone: 1 file, 27 tests |
| `corepack pnpm test:integration` | PASS final standalone and aggregate: 10 files, 221 tests |
| `corepack pnpm build` | PASS standalone and aggregate: packages, worker, optimized Next.js build |
| `corepack pnpm test:e2e` | PASS standalone and aggregate: 8 Chromium tests |
| `corepack pnpm check` | PASS in one final aggregate: lint/type/contracts, 131 unit, 221 integration, build, 8 E2E |
| `git diff --check` | PASS |

The isolated worktree used fresh synthetic databases on port 55445 for the final
migration bytes, then renamed them to the standard local `bm_dev` and `bm_test`
names. Earlier draft databases were retained as `bm_dev_draft_20260915` and
`bm_test_draft_20260915` rather than reset or deleted. Final migration replays
against the standard names reported 001–025 unchanged. The migration suite
itself created disposable databases to prove both clean and upgrade paths.

## Development failures retained

- The restricted-process infrastructure start initialized the cluster but could
  not create/re-execute PostgreSQL's Windows restricted token. The identical
  scoped host invocation started it successfully; no production service was
  involved.
- A frozen-install verification inside the restricted process could not replace
  Windows package links. The scoped retry passed, reused five cached packages,
  downloaded nothing, and did not change the lockfile.
- The first focused projection run passed 25/26 policy tests but a forbidden-key
  assertion matched `attempt` inside the valid value `entry_attachment`. The
  assertion was corrected to inspect property names; the final expanded suite
  passed 28/28.
- One unit run executed concurrently with contract validation and timed out in
  an unchanged BM-007 module-load test at 20 seconds (130/131 passed). It passed
  immediately when rerun alone, and the final aggregate passed 131/131 without
  changing the test or timeout.

## Security, configuration, and release review

Only synthetic local identities and metadata were used. No production or third-
party system, credentials, raw file bytes, or real tenant data were accessed.
The ignored local `.env` is the only environment setup; no secret, dependency,
lockfile, public contract, event, table, provider, application route, storage
adapter, or worker was added or changed.

Migration 025 adds one fixed-search-path SECURITY DEFINER projection owned by
the existing NOLOGIN application-command executor. It returns no storage or
capability data and performs no writes. Application and worker raw ACLs are not
broadened.

Nothing was pushed, merged, deployed, or sent externally. BM-008 remains paused
until this prerequisite receives Lead/QA approval and is merged. BM-009 was not
started; employee responsibility remains fail-closed.

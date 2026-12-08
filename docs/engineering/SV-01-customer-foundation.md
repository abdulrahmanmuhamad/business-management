# SV-01 implementation handoff

Base: `45f0a6a1b3a14b73965274089209ab51178b90cc`; branch
`codex/customer-foundation`. Additive migration 246 preserves migrations 001–245,
the one-use first-business bootstrap and all existing tenants/locations/history.

Implemented: operator-issued immutable customer setup, controlled owner OTP
eligibility, verified intended-owner acceptance, atomic tenant/entity/location/
protected-owner provisioning, canonical photo-required default, current account
and operator authority checks, serialized same-key retries/changed-intent refusal,
resumable failure rollback, technical setup metadata, initial explicit trial
state and append-only attributed effective-dated lifecycle foundation. The
provisioning operator receives no customer membership or finance grant.

Seven API operations have full request/reply/path/query/key contracts. New
parameter-rule annotations preserve exact per-operation constraints while the
existing code-derived regeneration check stays enabled. Small JSON reads are
bounded to 8 KiB and require sign-in before the body is read. Ordinary browser
origin protections remain required, including callers claiming to be mobile.

Validation performed 2026-12-08 with Node 24.21.0, pnpm 12.3.4, actual isolated
PostgreSQL 18.6 on loopback port 55434 and distinct migrator/application/worker
roles:

| Command | Observed result |
|---|---|
| `pnpm install --frozen-lockfile` | pass |
| `pnpm db:migrate:test` | migration 246 applies and replays |
| `pnpm lint` | pass |
| `pnpm typecheck` | pass, all workspaces and repair-test types |
| `pnpm contracts:check` | pass, all 417 served operations listed and code-derived entries agree |
| `pnpm exec vitest run --config vitest.unit.config.ts tests/unit/customer-api-boundary.test.ts tests/unit/request-rules.test.ts` | 7 passed (5 new boundary cases and 2 request-rule checks) |
| `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/customer-onboarding.test.ts` | 8 passed |
| `git diff --check` | pass |

The integration cases provision distinct unrelated synthetic owners, two
businesses owned by the same person, and a shared person who is primary owner in
one tenant and employee in another. They assert actual tenant/entity/membership
counts, no operator membership, unchanged scoped roles/drafts, photo rules,
concurrent convergence, altered-intent refusal, account/operator revocation,
expiry, injected provision rollback and resumption, lifecycle version races and
preservation of a synthetic internal tenant without a commercial account.

The identity fixtures explicitly set a verified result; they are not real email
delivery evidence. New owner enrollment/acceptance UI and an actual isolated
browser OTP journey are follow-up work. This handoff does not claim a browser
study, full `pnpm check`, hosted CI, review approval, staging or production deploy.
It does not complete SV-02's entire isolation matrix or SV-03: lifecycle writes
are projected but not yet enforced across every command, customer-wide
asynchronous data/evidence export and offboarding are not implemented here.
Billing and all commercial restrictions for existing internal tenants remain
off. Customer retention awaits an owner-approved policy; automatic deletion is
false.

Next dependency-ready foundation task: atomic tenant budgets and export leases
for SV-05; then asynchronous complete export and billing receipt/state storage.
Follow [customer-onboarding.md](../runbooks/customer-onboarding.md) for supported
API steps and forward-only rollback posture.

Hosted CI found the enrollment-contract test still pinned the complete pre-SV-01
OpenAPI hash. The follow-up authorizes the new hash only with an exact comparison
to `45f0a6a1`: precisely seven new customer paths and `CodeCustomerLifecycle` /
`CodeCustomerSetup`, with every pre-existing operation/schema/document field
unchanged. The earlier W12 and historical hash/semantic guards remain enabled.
The focused `enrollment-contract.test.ts` run passed all 11 tests. A requested
full unit run in the combined working tree (including unmerged migration 250)
observed 1290 passed / 10 failed: nine timeouts during heavy local executor
contention and the existing staging migration-head compatibility assertion.
That full run is failed evidence; hosted CI and the final combined gate remain
required. No timeout, retry or historical guard was relaxed.

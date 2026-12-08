# SV-05 shared budget and export-lease foundation

Additive migration 247 and `packages/database/src/customer-budgets.ts` provide
server-side shared counters and leases. No commercial allowance, price or
automatic restriction is added to an existing tenant. Absent policy means
unlimited measured requests. Limits, exact integer units and policy overrides
are customer-scoped; operator configuration requires a verified passkey session,
expected version, immutable command intent and an attributed append-only reason.

Resources: `ocr`, `storage_bytes`, `exports`, `api_requests`. Storage is a lifetime
gauge; other windows are configurable fixed UTC epoch windows (default 86400 s
when measuring without a policy). A used period cannot silently be reset by
changing its window length. Customer usage explicitly describes coverage as
`instrumented_resource_requests`; it does not pretend to include uninstrumented
historical private files or prove physical storage reconciliation.

Producer integration requirements:

- Run the canonical business action/field/location guard before reserving any
  resource. A quota allowance grants no financial/evidence permission.
- `consumeCustomerApiBudget` counts each authenticated attempt atomically, with
  no caller-controlled replay key and no row per API request. Exempt approved
  financial command recovery/read/export rights from a quota-induced lockout.
- `consumeCustomerBudget` charges one authorized accepted OCR/export request,
  keyed by its original immutable durable work identity, in a single transaction.
  Its committed receipt is reusable after the allowance is exhausted. Queue the
  accepted work through the existing domain command; a redirect or new retry key
  cannot substitute for the accepted identity. Workers receive no generic quota
  finalization capability.
- Storage intake may use `reserveCustomerBudget` then `finishCustomerBudget` with
  the exact fence token. Holds count toward admission; uncommitted holds expire
  (default 120 s, bounded 1–600 s) and are released on the next scope admission or
  usage read. At most 100 uncommitted holds exist per scope. A released/expired
  same-intent request rearms its receipt with a new token. Old holders cannot
  commit. Committed charges cannot be casually released. Couple accepted content
  and charge completion carefully; resolve the original producer command before
  retrying an uncertain accepted save. Do not claim total physical-storage
  enforcement until every private producer and historical reconciliation are
  wired and tested.
- `acquireCustomerExportLease` / `renewCustomerExportLease` /
  `releaseCustomerExportLease` coordinate two global preparations, one per tenant
  and one per `(tenant, actor)` across replicas. Renewals share the admission lock
  and cannot revive an expired token. Check current action authority throughout
  preparation and before publication; stop when lease renewal fails. Evidence
  storage must separately be shared or replica use must stay disabled.

The context is derived from a live authenticated session and active membership
or a current approved support grant, never a caller's tenant GUC. Account,
membership, session and support principals are locked while admitting work;
expiry is rechecked after waiting for the quota/lease mutex. Usage summaries are
owner/partner-only. Support access remains conditional on the canonical producer
grant checks and its current exact scope.

**Accountant integration:** migration 250 resolves the first foundation's missing
accountant context. Accountant authority is a separate non-membership path whose
canonical `accountant_session` can resolve a different customer than the
session's selected membership. A server adapter that has passed the existing
accountant guard supplies `scope: "accountant"` to budget/lease functions. The
database resolves the actual accountant tenant and exact allowed location from
that canonical function, then locks the current approved access. It accepts
only export/API resources in that mode; it creates no membership, grants no
business permission and never uses the shell's selected business to bill that
accountant export. Old member/support RPC signatures remain compatible wrappers.

Validation on Node 24.21.0 / pnpm 12.3.4 / real isolated PostgreSQL 18.6:

| Command | Observed result |
|---|---|
| `pnpm db:migrate:test` | migration 247 applies and replays |
| `pnpm exec vitest run --config vitest.integration.config.ts tests/integration/customer-budgets.test.ts tests/integration/customer-onboarding.test.ts` | 19 passed (11 quota/lease and 8 onboarding/lifecycle) |
| `pnpm lint` | pass |
| `pnpm typecheck` | pass |
| `git diff --check` | pass |

Quota cases include 20 concurrent requests against allowance 10, exact counters
beyond JavaScript's safe integer range, identical keys across tenants, shared
identity, changed-intent refusal, replay after exhaustion, storage holds, expiry,
fence rotation, 100 outstanding holds plus an intentionally imported 101st
expired receipt, account revocation, policy history and worker privilege refusal.
Export cases prove customer/person/global contention, cross-customer shared
identity, stale-token release/renewal refusal and an uncommitted renewal spanning
the old committed expiry while another acquisition waits on its mutex.

This is foundation evidence, not completed SV-05 acceptance. Producer wiring,
actual 100-user workload/interference measurements, queue
fairness, storage reconciliation, full `pnpm check`, hosted CI, staging and
operational acceptance remain separate gates. Migration rollback is forward-only;
keep all usage/history/receipts and use a compatible app or a reviewed forward fix.

Migration 250 was tested with the existing 11 quota/lease cases and four new
accountant cases: **15 passed** on PostgreSQL 18.6. A verified person owns A while
an unrelated owner invites the same person as B's accountant through the actual
controlled invitation/redemption functions. Equal keys charge separate tenants,
the session's selected A stays unchanged, no B membership exists, A/B leases can
coexist for the same person, wrong scope/location and accountant storage/OCR
requests refuse, no selected membership is needed for the accountant path, and
removal denies the next budget/lease request while A's owner access stays valid.
The internal context helper uses the existing accountant enrollment owner for
its exact access-row lock; no RLS table policy is broadened. The worker receives
no new capability. Consumer integration and hosted final checks remain required.

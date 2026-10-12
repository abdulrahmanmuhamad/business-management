# P1-GAP-02 R2 — exact draft-bound publication review

Date: 2026-10-12

Ticket: `P1-GAP-02 R2 — exact draft-bound publication review and accurate recovery documentation`

Branch: `codex/schedule-overrides-coverage-ux-r2`

Starting SHA: `97cf2611f459712bf283e1ebef9e472cb7662d57`

Approved base: `124b4afc778e971295e8b6e8675bf3dc94641dd6`

The final local commit is reported in the handoff because a commit cannot contain
its own SHA. The approved base is an ancestor of the starting SHA. Preflight
found the expected branch, starting SHA, clean worktree, and protected migration
bytes. Nothing was pushed, merged, deployed, or sent to an external system.

## Closure matrix

| Finding or proof gap | R2 closure | Executable proof | Result |
| --- | --- | --- | --- |
| HIGH: a review of Draft A could authorize materially different Draft B when both shared the same published version and override IDs | Migration 062 replaces caller-supplied version/ID acknowledgement with an opaque server-owned receipt bound to actor, tenant, location, draft ID/version, current published ID/version, canonical proposal hash, and authoritative impact hash | Exact-061 executable reproduction plus corrected scheduling integration and authenticated HTTP/browser cross-draft regressions | Closed locally |
| Review could drift between display and mutation | Review and publish share the canonical proposal and impact implementations; publish locks the location settings and draft/current schedule aggregate, then recomputes and compares before mutation | Proposal tamper, impact change, wrong version, expiration, and concurrent override/publication tests | Closed locally |
| Receipt possession could broaden authority or replay after authority loss | Both review and publish resolve the authenticated session and recheck current `approve` authority; the receipt also binds the actor and membership/support context | Different-actor/tenant/location tests and revoked-manager replay test | Closed locally |
| Old HTTP fields or direct database functions could bypass review | The old reviewed and underlying unreviewed functions are non-executable by runtime roles. Deprecated HTTP fields are accepted only to route an exact pre-062 committed retry and are never treated as evidence. A new impact-bearing publication requires a valid receipt | ACL checks, legacy-field HTTP rejection, missing-receipt rejection, and exact pre-062 committed replay test | Closed locally |
| Recovery report incorrectly said the historical restored database was migrated through 061 | Historical restore evidence and later populated upgrade evidence are now reported separately | Historical-wrapper guard tests plus migration preservation/rollback tests | Corrected |

Independent R1 pagination, READ_ONLY support projection, and assignment-conflict
recovery closures remain attributed to the R1 evidence. R2 did not change their
database projections or authority semantics. The affected scheduling browser
journey reruns READ_ONLY/FULL visibility and conflict recovery because that same
file now carries the review-receipt regression.

## R2-01 reproduction

`tests/integration/migrations.test.ts` builds an exact migration-061 database and
executes the vulnerable sequence:

1. publish a baseline schedule and apply a dated override;
2. create Draft A and review its replacement impact;
3. create materially different Draft B against the same baseline;
4. submit Draft A's published-version/override-ID acknowledgement while
   publishing Draft B.

The migration-061 function accepts Draft B. The corrected
`tests/integration/scheduling-application.test.ts` sequence submits Draft A's
receipt for Draft B and receives `BM409`; published schedules, assignments,
overrides, audit, outbox, and idempotency facts remain equivalent across the
denial.

## R2-02 authoritative review evidence

Migration 062 adds `bm.schedule_publication_review_receipts`. The browser sees
only a random UUID receipt ID, expiry, and the bounded before/after impact
projection. The server-owned row binds:

- tenant and authenticated actor;
- membership or approved support-grant context;
- location;
- draft schedule ID and version;
- current published schedule ID and version, including the no-current case;
- SHA-256 identity of deterministic canonical proposed assignments;
- SHA-256 identity of the exact authoritative impact projection;
- issuance, expiry, and single-consumption state.

`bm.canonical_schedule_publication_proposal(jsonb)` rejects unknown, missing,
malformed, empty, or oversized input. It casts every publication-authoritative
UUID, date, local timestamp, UTC instant, UTC offset, and overlap decision,
normalizes UTC display, constructs a fixed JSON shape, and sorts the resulting
objects. Object key order, assignment array order, UUID spelling, and equivalent
instant offsets therefore share an identity; any authoritative value change
changes the identity.

`bm.schedule_replacement_impact_identity(...)` is the single source for both the
displayed review and publication verification. Each affected override includes
the override ID/version, target assignment ID/version, effective assignment
ID/version, effective subject and interval, proposed subject, employee-location,
template and interval identities, disposition, and retained-history marker.

Publication performs authentication and current authorization before replay or
mutation. It takes the established location-settings and draft/current schedule
locks, validates draft/current versions, recomputes canonical proposal and
impacts in the same transaction, locks and verifies the receipt, marks it
consumed, and invokes the existing publication mutation without releasing the
locks. A concurrent override must advance the locked schedule aggregate before
publication can proceed; a concurrent publication changes the current schedule
identity. Both make the losing publication fail closed.

Identical committed retries use the reviewed operation's canonical idempotency
record before considering the nested historical record. A changed receipt or
business proposal under the same key conflicts. Current authority is checked
before replay. An exact command committed before 062 can still return its
stored response if its historical raw payload and actor match; it performs no
new publication effects. A new no-impact publication may retain the documented
omitted-review compatibility because authoritative recomputation proves that no
override impact exists. As soon as impact exists, omission and both deprecated
R1 fields fail closed.

The owner UI stores the receipt with the rendered impact, publishes that exact
receipt, and clears it on proposal, date, draft, endpoint/location, or baseline
change. It no longer performs a fresh invisible review at click time. A
publication conflict retains the editable proposal and dates, refreshes the
authoritative baseline, and removes the stale receipt/acknowledgement. The user
must create and review a new replacement before publishing.

## R2-03 migration and security

Schema migration:
`packages/database/migrations/062_schedule_publication_review_receipts.sql`.

| Artifact | Canonical SHA-256 |
| --- | --- |
| Protected migration 060 | `c1a9fc3d740c4321f43529c456232a27646d9fa6a899356cf092420f24024bf0` |
| Protected migration 061 | `25fa61b494d644d0f5b904cb6f7c9ae543338ad9ff0337380c25861b45ce50eb` |
| New migration 062 | `c24d735ac1389bb92853f31007cd32ac31b1ce2a1b3ae968003c1fef1739f973` |

The migration suite compares 001–059 with the approved base, 060 with its
approved R1 source, and 061 with the R2 starting SHA. Only 062 is new.

The receipt table is owned by `bm_queue_executor`, has enabled and forced RLS,
and grants no direct DML to `PUBLIC`, `bm_app`, or `bm_worker`. Runtime roles
cannot assume the executor role. New security-definer functions are executor
owned with `search_path=pg_catalog`; only review and the new receipt-bound
publish function are executable by `bm_app`. Helpers, the old reviewed function,
and the underlying unreviewed function are not runtime-executable. Executor
schema `CREATE` is revoked at migration end and is also proved revoked after a
faulted migration.

The new table contains no employee labels, grant scopes, permission internals,
or bearer credentials. The returned impact is limited to scheduling identities
already authorized for the reviewing actor. Receipt IDs are not logged.

No dependency, lockfile, environment variable, event name/version, event
payload, or event binding changed. The migration-head guards, backup allowlist,
release-record validator, and canonical/generated OpenAPI and JSON Schema files
advance to 062.

## API and contract changes

`GET /api/v1/locations/{locationId}/schedules/{scheduleId}/replacement-impact`
now returns `reviewReceiptId` and `reviewExpiresAt` with the exact impact fields
listed above.

`POST /api/v1/locations/{locationId}/schedules/{scheduleId}/publish` accepts
`review_receipt_id`. `reviewed_published_schedule_version` and
`acknowledged_override_ids` remain deprecated parser inputs only for an exact
historical replay and do not establish review evidence.

The database adapter and application boundary carry the opaque receipt. Clients
still do not supply assignments to the public publish route; the server
materializes the persisted draft and canonicalizes its authoritative assignment
proposal.

## R2-04 regression coverage

The database/application matrix covers exact review success; cross-draft,
cross-location, cross-tenant and different-actor reuse; wrong draft version;
changed proposal; changed impact after override; missing, random, expired and
consumed receipts; canonical reordering; replacement outside affected dates;
identical replay; changed receipt/proposal under the same key; authority loss;
and exact pre-062 retry compatibility. Denied commands compare schedule,
assignment, override, audit, outbox and idempotency facts. Two lock-contention
tests use distinct real PostgreSQL sessions: a queued override wins before the
reviewed publication, and two reviewed publications race for one current
schedule.

The authenticated HTTP/browser journey adds malformed receipt, deprecated-field
bypass, direct cross-draft reuse, no-side-effect baseline checks, proposal-change
invalidation, and conflict recovery. On mobile width it proves that form dates
and selected weekdays survive while the old impact region disappears and the
publish button remains disabled until a new draft and review are created.

## R2-05 recovery evidence correction

The independently verified R1 historical recovery evidence remains valid but
was described inaccurately. The supported historical wrapper did exactly this:

1. authenticated and restored the migration-059 encrypted backup into a
   disposable database;
2. verified the historical source identity, head `059`, and count `59`;
3. reconciled the restored evidence files against authoritative database
   references;
4. emitted success only after reconciliation; and
5. deleted the disposable database and plaintext restore material.

It did **not** migrate that restored database through 061. R2 does not modify the
wrapper to manufacture that claim.

Forward migration evidence is separate. Disposable PostgreSQL 18.6 tests apply
populated exact 059 through 060/061/062 and populated exact 061 through 062,
then replay the migration ledger. The collective fixtures preserve tenants,
locations, employment, permission grants, schedules, assignments, dated
override/history, temporary coverage, time logs, operational/evidence records,
audit, outbox and idempotency facts. A fault appended to 062 through the real
migration runner proves transaction rollback: ledger stays at 61, the receipt
table and new functions are absent, the 061 ACL remains, executor `CREATE`
remains revoked, and protected data is unchanged.

The previously approved R1 encrypted-backup identities, hashes, fail-closed
missing-object proof, and cleanup observations remain independently attributed
to that R1 rehearsal. R2 changes only current-head guards and documentation; it
does not claim a new deployment or full recovery drill.

## Validation evidence

Toolchain: Node 24.21.0, pnpm 12.3.4, and native PostgreSQL 18.6 on isolated
loopback port 55454. All data and identities are synthetic.

| Command / proof | Final result |
| --- | --- |
| `corepack pnpm env:check` | PASS; development environment valid for Node 24.21.0 and pnpm 12.3.4 |
| `corepack pnpm lint` | PASS; zero warnings and intended lint diagnostics verified |
| `corepack pnpm typecheck` | PASS; all nine workspaces |
| `corepack pnpm contracts:check` | PASS; OpenAPI 3.1, JSON Schema 2020-12, 19 event bindings, 132 schema examples, and 59 semantic examples |
| affected publication/head-guard unit tests | PASS; 5 files, 63/63 tests |
| migration + scheduling integration aggregate | PASS; 2 files, 113/113 tests in 391.29 seconds |
| `corepack pnpm build` | PASS; all workspaces and 45 generated Next.js pages, including replacement-impact |
| `corepack pnpm test:e2e tests/e2e/scheduling.spec.ts` | PASS; 3/3 authenticated scheduling tests in 19.4 seconds; outage database removed and absence verified |
| `git diff --check` and protected-byte checks | PASS; no whitespace errors, approved base remains an ancestor, protected 060/061 hashes match, and only 062 is added |

Initial/setup failures are kept separate from final product results:

- the first dependency-backed environment check ran before the ignored local
  `.env` existed; after creating the documented isolated local configuration,
  environment validation passed;
- Windows PostgreSQL initialization completed but the sandboxed background
  process returned a restricted-token status; starting the same isolated data
  directory through the approved background-process boundary succeeded;
- the first browser command ran before `packages/database/dist` existed and
  stopped before Playwright; the production build supplied compiled packages;
- the first new conflict-recovery browser assertion exposed that the client
  cleared stale review evidence but did not install the already-fetched new
  baseline. The client now updates the authoritative baseline without replacing
  form values; the focused scheduling run then passed 3/3 without timeout or
  retry changes;
- the first final integration aggregate passed 112/113; the only failure was an
  older populated-058 fixture expecting the previous ledger count `61` after
  all 62 migrations had successfully applied and replayed. The focused case
  passed after correcting that bookkeeping assertion, and the complete final
  aggregate passed 113/113.

## Local owner review

1. Use only the ignored local synthetic configuration. Start PostgreSQL 18.6,
   initialize roles, migrate through 062, and run the schedule-coverage seed.
2. Sign in through the local OTP capture adapter as the synthetic owner.
3. Create a replacement that overlaps a dated override. Confirm that the UI
   renders effective and proposed employee/template/interval details and keeps
   Publish disabled until acknowledgement.
4. Change a weekday, date, location, or draft. Confirm the old impact disappears
   and cannot authorize publication. Create a new draft and review it again.
5. After review, apply a separate one-date override. Confirm publication stops,
   the form proposal remains, the stale review is gone, and a new replacement
   review is required.
6. Inspect retained override and assignment history after a valid replacement.
   The UI makes no physical-attendance, worked-time, earned-pay, or payroll
   claim.

## Rollback, limits, and next task

Migration 062 is additive and forward-only. Rolling application code back while
retaining 062 does not authorize the old application publish paths because their
runtime execute grants remain revoked. A schema rollback requires a separately
reviewed forward migration and must preserve receipt/audit history as required
by policy. Receipts expire after 15 minutes; routine expiry cleanup is not part
of this ticket and no cleanup worker was introduced.

This is local synthetic evidence, not staging or production evidence. Lead/QA
approval is required before merge and human approval before production release.
The next dependency-ready task is independent focused R2 closure QA. Weekly
workforce comparison remains a separate ticket, and deployment remains deferred
for the related-ticket batch.

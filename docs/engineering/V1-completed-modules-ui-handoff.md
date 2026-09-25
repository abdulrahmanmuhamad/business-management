# V1 completed modules UI handoff

Prepared: 2026-09-25

Task: Complete V1 discovery APIs, selector integration and empty-state reliability

Branch: `codex/v1-completed-modules-ui`

Required start: `7ae8bb44436efff31b0ac1f03790a9332ef79b9c`

Original protected base: `14869dca04c1e582a28a69aa9f26b4f48d9a6107`

## Authoritative current status

This section replaces all earlier current-status matrices. The historical record at
the end is evidence history only and must not be read as the present status.

Verdict: **UI PARTIAL - CONTRACT AND ACCEPTANCE GAPS REMAIN**.

The empty-day payout defect and the confirmed discovery API dependencies are
repaired. Their supported selectors are connected to Operations, Schedule,
Workforce, Pay, POS and Administration. The requested final verdict is withheld
because support-request bootstrap, ordinary configuration provisioning, selector
load-more/search, and several browser mutation journeys remain incomplete or
untested. No raw-ID form or fake success was added to conceal those gaps.

## Ordered commits

1. `3e726258863fd250724c34f4e80e8c0e34fc015c` - `fix(database): support empty payout day snapshots`
   - Migration 045 and its Foundation, browser and migration regressions.
2. `e4c01e62d69270e9d363a99e13acc22863ae5e49` - `feat(discovery): add authorized selector APIs`
   - Location and administration discovery routes, cursor helper, canonical and
     generated contracts, migration 046, database wrapper and focused tests.
3. Selector/browser integration - current final task slice. Its SHA is reported in
   the final task response because a commit cannot include its own SHA.

## Empty-day closure

Migration 045 makes `bm.list_payouts_frozen` persist the synthetic business day
after current authority is established and before its snapshot row references that
day. A valid authorized location/date with no payouts now returns `items: []` and
`next_cursor: null`; Safe Drop totals remain exact zero USD values. The read creates
no payout, economic event, business audit event or outbox record. Focused PostgreSQL
coverage also proves first payout creation and concurrent first-read/create snapshot
behavior.

## Discovery endpoint matrix

| Endpoint | Kinds and projection | Authority and privacy | Paging |
|---|---|---|---|
| `GET /api/v1/locations/{locationId}/discovery` | `pnc_machine`: active ID/label; `pos_report`: ID/version/date/current; `sales_category`: configured ID/label; `person`: name, membership and employee-location identity/version/status; `schedule_person`: name and schedule identity only; `calculation_policy`, `workweek_policy`: configured ID/label; `pay_period`: employee-location period identity/label; `payment_event`: eligible event/version/remaining exact money | Exact current tenant/location and feature authority in Foundation; payroll-bearing `person`, period and payment-event projections are unavailable to scheduling-only viewers; `schedule_person` contains no payroll state | `limit` 1-50, search up to 100 characters, stable ID order, HMAC cursor bound to session/location/kind/query/limit |
| `GET /api/v1/administration/discovery` | membership, exact-email invitable user, assignment, permission grant, addressed support grant, approved administrator identity | Active owner/partner tenant context; protected-primary marker retained; no global user or administrator directory; unaddressed support identities are absent | Same bounded signed-cursor contract; exact-email lookup is not paged |

Both routes require normal same-origin browser reads, return `Cache-Control:
no-store, private`, use Foundation wrappers instead of handler SQL, and map
inaccessible scope nondisclosively. Each continuation re-establishes current session
authority. Cursor tampering and location substitution return 400.

## Migrations

| Migration | SHA-256 | Purpose |
|---|---|---|
| 045 | `b57f4d16e8e4b0288547420d42f3daea271062ae8ea20ee2a7b63760e88d193d` | Empty payout-day snapshot prerequisite |
| 046 | `8128d9a8713a98e4a445afe3383df08df8b9b71ea1d67113d47b2f09a9c08aea` | Authorized V1 discovery functions |
| 047 | `7bd948d0da15cb8a198c029eafa85e2b3a62f86665a4ab5d66ec0696b3f93a69` | Schedule-only people projection without payroll state |

Migrations 001-044 are unchanged. Clean apply/replay and upgrade-preservation tests
cover 045-047 using task-owned native PostgreSQL 18.6 on port 55439.

## Capability mapping

| Capability | UI | API / Foundation | Browser evidence | Status |
|---|---|---|---|---|
| Empty authorized payout day | Operations date load | payout list snapshot | Empty list and zero Safe Drop totals before any payout | Complete |
| PNC Safe | Labeled category/machine selectors | location discovery plus existing Safe Drop create | Selected `Front counter PNC`; USD 12.34 created | Complete for first page |
| Payroll payout | Labeled employee selector | payroll-authorized `person` plus payout create | USD 50.00 payout to named worker | Complete for first page |
| Scheduling people | Named employee selector | payroll-free `schedule_person` | Scheduling-only manager loads published assignment without payroll fields | Complete for first page |
| Employee relationship and policies | Membership, employee, calculation-policy and workweek-policy selectors | discovery plus existing employee-location/rate/payday commands | Rate and payday mutations pass; relationship form renders but create/update mutation is not exercised | Partial |
| Payroll allocation | Named payout event and pay-period selectors | `payment_event`, `pay_period`, allocation command | Browser receives 201 allocating USD 50.00 | Complete for first page |
| POS recovery and categories | Report recovery and configured category inputs | `pos_report`, exact detail, `sales_category` | Upload, clean verification, submit, Fuel sales, reload and fresh-session reopen pass | Partial: replacement mutation is not exercised |
| Membership and permission administration | Exact-email account lookup, membership/assignment/delegation forms and discovered lists | administration discovery and existing commands | Owner page hydrates and is responsive; mutation journey is not exercised | Partial |
| Support approval/revocation | Addressed grant list and owner-authorized actions | `support_grant`, approval and revoke commands | API suites cover commands; new UI actions are not exercised in this task browser journey | Partial |
| Support request/activation | No misleading owner controls | request requires ungranted platform administrator; activation requires addressed administrator | No complete UI journey is possible with current bootstrap model | Blocked |

## Browser evidence

The focused persisted-data browser test passes with genuine sessions and network
operations. It covers empty Operations, PNC Safe, owner and Payroll payouts,
scheduling-only access, unscheduled-work review, rate/payday setup, payroll
allocation, employee advance, POS evidence/sales, reload recovery, fresh-session
recovery, Administration hydration and a 320px overflow assertion. Expected cursor
tamper/scope-substitution 400 responses are asserted explicitly and excluded from
the unexpected-error collector; all other console, page, network and API failures
must remain empty.

The repository viewport test passes across 320x568, 390x844, 768x1024 and
1366x820 for all six module pages. Screenshots inspected during this task include
loaded Operations desktop, Pay phone, POS desktop and Administration 320px, plus
empty-state Operations 320px, POS tablet and Workforce desktop. The post-build
final screenshots and aggregate result are recorded in the final task response.

## Remaining genuine gaps

1. **Support request bootstrap.** `POST /support-grants` correctly requires the
   addressed active platform administrator to request access for itself. An
   administrator without a grant is intentionally pending and has no business
   shell. No authorized tenant/location discovery or invitation/request token
   exists for that pending identity. The owner cannot request on its behalf and no
   global tenant/location or administrator directory may be invented. A new product
   contract is required for an owner-issued invitation or another privacy-safe
   bootstrap mechanism, followed by a platform-admin request/activation UI.
2. **Configuration provisioning.** Sales categories, calculation policies and
   workweek policies are read from `tenant_settings`, but no public command or
   ordinary-user setup workflow provisions those arrays. Tests use Foundation
   fixtures to prove the read projection; that is not a production setup path. The
   product needs schemas, authorization, history and mutation contracts before a
   configuration UI can be complete.
3. **Selector continuation UI.** APIs and tests support bounded search and signed
   continuation beyond page one. Current screens load only the first bounded page
   for most selectors and do not expose load-more/search controls. This prevents a
   completion claim for tenants with more than 50 matching records.
4. **Missing browser mutation evidence.** POS replacement, employee-location
   create/update, membership/permission commands, and support approval/revoke are
   not completed as browser journeys in this task slice.

## Validation record

Focused passes before the final aggregate:

- typecheck and lint
- canonical/generated contract synchronization and contract validation
- discovery cursor unit test
- PostgreSQL discovery integration suite, empty-payout regression and migration
  clean/replay/upgrade checks
- production build with migrations 001-047
- persisted V1 browser workflow: 1/1
- release viewport matrix: 1/1, 24 screenshots, no horizontal overflow

The required one normal `corepack pnpm check`, its first result, protected migration
byte verification, cumulative `git diff --check`, final commit SHA and stopped
task-resource state are reported after the final integration run. Its initial
integration result failed 578/579 because discovery setup had not revoked a
temporary `CREATE` grant from `bm_queue_executor`; the migration 047 cleanup and focused
post-failure evidence are recorded in the final task response.

## Historical record

Earlier work established the six responsive module screens and browser-compatible
same-origin reads. Its initial handoff correctly identified PNC, POS, people,
payroll and administration discovery as dependencies, but its old `UI PARTIAL`
matrices and pre-discovery browser banners are superseded by this document's
authoritative sections. The prior aggregate passed environment, lint, typecheck,
contracts, unit, integration and build; its initial full E2E run had two focus-ring
contrast failures, and a later focused/full E2E rerun passed after correcting the
shared focus color. That historical initial aggregate remains recorded as failed and
is not reclassified.

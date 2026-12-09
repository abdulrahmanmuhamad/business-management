# SV-05: shared export admission and current download authority

Implementation slice, December 8, 2026. This does not close SV-05 or the paid-launch program.

All six existing download families now use the database's global/customer/person
lease before accepting expensive preparation. The lease remains held through the
last byte, consumer cancellation or failure, including streamed accountant and
closed-month packages. The existing process-local two-renderer memory limit is
retained. Its person/window keys now combine the canonical customer with the
authenticated server actor, so one identity's unrelated businesses do not block
each other as the same local person.

The allowed lease facade reads only the canonical `app.tenant_id` from the same
locked transaction. Accountant context B is used even if the person's selected
membership is A. The actor comes from the authenticated server context; request
headers, query/body actor fields and caller retry keys cannot supply that identity.
No table/schema ACL was widened to obtain metadata.

Admission binds the original server-resolved customer and acquires its slot and
consumes one export allowance in a single database transaction. The canonical
command holds session/access locks until commit. A normal business switch between
the route check and admission refuses the request and rolls back its new lease;
a switch after acceptance cannot move its charge. Accountant admission binds the
original canonical access ID, so unrelated membership selection A → C continues
to charge accountant customer B. No schema or ACL changes are required.

Preparation uses a fresh server work identity and consumes one export allowance
once. Rejected action authority consumes none. A failed accepted rendering can
still have consumed work and is counted as preparation. Limits are configurable;
existing uncommercialized businesses retain unlimited defaults. A refusal uses
the database's reset delay, and an accepted near-limit preparation can return
`X-BM-Usage-Warning: exports`. There is no price or billing activation in this change.

Admission never grants business permission. Operational reports prove the bounded
revision and export fields before charging. POS retains its existing financial
report export policy plus canonical source reads. Fuel retains its existing Fuel
read/field scope. Accountant exports compare the whole authorized view, including
locations, areas and pay-rate visibility. Each family supplies a fresh exact-scope
check before charging, after rendering and immediately before each output chunk.
Cancellation/lost admission is checked again after that asynchronous check. Bytes
already delivered cannot be recalled.

The three older accountant/month GET handlers now apply the existing browser
read-origin guard before authentication and admission, matching POS/Fuel/reports.
Missing browser origin metadata or cross-site requests cannot spend a signed-in
customer's allowance, and a purported mobile/actor header does not bypass it.
Normal same-origin browser Fetch Metadata remains valid. Six dedicated guard
cases prove denial before authentication/lease/charging and preserve that browser
path; synthetic API download calls supply the same explicit browser read headers.

Leases renew every 30 seconds, have a 120-second server fence, and stop at a
15-minute preparation/transfer ceiling. These are resource controls, not measured
capacity or service-level claims. A lost fence or unavailable authorization stops
publication; stale cleanup cannot release a replacement. Canceled preparation
keeps its slot until the producer exits; disconnected streams cancel their source.
If revocation prevents authenticated release, the server lease expires without a
generic privileged cleanup bypass.

The six GET contracts now include the real admission/cancellation refusals. Three
older message-only failures are normalized to their documented error envelope.
The response-stream wrapper preserves the original producer's status, media and
headers. Exact before/after operation hashes authorize only these six revisions;
the seven onboarding additions and all older contract-history guards remain.

## Verification

- Real PostgreSQL 18.6: 27 cases across customer budgets, accountant scope and
  route authority and customer binding. Includes composed local/shared admission for one identity in
  two customers, same-session accountant B selection, quota effects, crash/rearm
  fencing, logout during preparation, denied report with no charge, a real export
  grant revoked during held rendering, and revocation before the first byte.
- Focused unit/contract checks: 28 cases across five files, including actual
  refusal responses validated against OpenAPI, cancellation during an awaited
  authority check, final-byte release and existing strict contract history.
- Web and expanded test type checks passed. Contract validation passed all 417
  currently served operations, pinned examples and code-derived entries.
- Earlier resource-start failures, an invalid protected-primary-owner fixture,
  the deliberately denied `bm_auth` metadata query and an intermediate variable
  shadowing type error remain failed evidence. They were corrected without
  widening privileges, weakening assertions, or counting a blocked run as a pass.

The normal business-switch mismatch was independently reproduced before this
fix. The first new concurrency fixture incorrectly depended on another database
role's hidden query text; it was corrected to observe PostgreSQL locks. Its
abandoned synthetic lease affected a subsequent run. Both failures are retained;
a fresh isolated test database passed all 27 final cases. No application guard,
assertion or timeout was weakened. Frozen installation, web/test typechecks,
focused lint and `git diff --check` passed on the corrected slice.

Independent final source review approved `4739894d` + `de116f1e`; its focused
unit/contract superset passed 34 cases. The actual fenced lease is rechecked
inside admission before commit, including after an ordinary membership addition
changes canonical accountant access. Both customers' leases and charges roll
back on mismatch. Generic migration250 primitives and future quota producers
still need their own context-after-wait proof; this facade does not establish it.

The initial hosted #307 head failed 12 existing export browser cases during
stream publication (`lease_lost`). Fresh Next request-context authentication is
being investigated; focused Node/database tests do not establish actual HTTP
transfer. The failure remains open until the corrected real browser paths pass.

Full `pnpm check`, fresh hosted CI and staging acceptance remain
required. The final test run also checks that a forged mobile/actor header cannot
replace browser origin protection or the actual quota author.

## Remaining SV-05 work

Tenant API-budget coverage, OCR/storage producer enforcement, truthful physical
storage reconciliation, customer/operator usage controls and the reproducible
100-user/two-customer interference workload remain separate engineering gates.
This slice supplies shared export enforcement; it does not claim those surfaces
are measured or complete. No destructive retention behavior is introduced.

# Force clock-out: original work coverage

The dedicated FX-06 browser journey exposed an actual save failure: a person
clocked in under approved temporary coverage that overlapped a published shift.
Force clock-out supplied the coverage clock's intentionally empty shift link,
while delegated time-log creation selected the published assignment first. The
canonical mismatch guard rejected the save with `INVALID_FIELDS`.

Additive migration251 gives the internal canonical time-log implementation an
explicit, validated source option. Only clock closure supplies it, from the
stored clock's kind and source. The existing application signature delegates
with no source option and retains its existing selection and mismatch checks.
Neither the application nor worker role can invoke the new internal overload.

Clock closure still verifies the original source with
`lock_time_log_subject_coverage`: exact tenant, location, employee assignment,
work interval, active coverage permissions or published schedule. It stores
that source in the immutable time-log provenance and retains the clock and
clock-stop source links. A revoked or mismatched source cannot be replaced by
another overlapping assignment. Current force-clock actor authorization, source
bounds, break clipping, author attribution, original command key, notifications
and finished-clock behavior remain in the canonical path. Automatic closure
uses the same implementation and retains the original coverage too.

The new real-PostgreSQL regression suite is
`tests/integration/clock-original-coverage.test.ts`. It exercises actual coverage
creation, publication, clock-in and force clock-out; verifies visible-command
results against immutable revisions, interval and source links; and covers pure
coverage, published clocks, revoked coverage, wrong subject/location/tenant,
operator revocation, concurrent force attempts, internal function permissions
and automatic closure. The original shift-clock and delegated time-log suites
remain required regression checks. The actual rebuilt browser assertion remains
a separate FX-06 gate.

Local verification on the pinned PostgreSQL18.6/Node24.21.0/pnpm12.3.4 toolchain:
all43 tests passed across the new suite and existing `bank-owed-clockout`,
`work-clock` and `bm015-manager-time-log-creation` suites. Focused ESLint passed.
The first run exposed an incorrect expected error in the new wrong-location
test (canonical lookup returns `BM404`); that assertion was corrected before
the final passing run. Hosted CI, combined candidate checks, staging deployment
and the rebuilt browser journey are separate gates; none is claimed here.

## Current authority after waiting

The independent review then identified a separate, reproduced authorization
race in the existing force-clock command. A request resolved the operator,
waited for a clock row, and still saved after another transaction suspended that
operator. The held-row PostgreSQL regression observed the forbidden success
before the correction; it now requires refusal with no saved clock stop,
time-log or idempotency receipt.

Additive migration252 checks and locks the actual session, active user, location,
exact active acting membership and relevant schedule-delegation ancestry after
the clock-row wait. It calls the shared canonical schedule policy with current
clock time. A private policy-instant overload preserves the old public signature
and its original statement-time behavior. Neither new internal function is
available to application or worker roles. A second current-authority check
before returning rolls the complete save back if a session or permission
deadline expires during a later source lock wait. The original coverage checks
from251 remain required.

The final focused run passed69/69 real-PostgreSQL tests across the expanded11
clock-source/current-authority cases and existing bank/clock, work-clock,
delegated time-log and schedule-foundation suites. Held-lock cases prove
suspension, logout, session deadline, manager permission/membership revocation,
permission deadline, an authorized manager control and expiry during the
original coverage lock wait. Focused ESLint and diff checks passed. This is
local engineering evidence; full combined/hosted/staging/browser gates remain
separate.

A bounded next-day policy probe then reproduced a midnight edge: the current
policy still used transaction-start `CURRENT_DATE`, permitting a manager
assignment after its last active day. Additive migration253 separates the
explicit policy instant and policy date in the same internal canonical core.
The existing eight-argument policy retains its exact statement instant and
transaction date; force-clock's private current policy derives the date from
the resumed instant. The helper likewise uses the current clock date. The
probe now denies the next-day assignment while preserving the legacy-date
control. All70 focused tests passed across the same five suites; the final
date/legacy-date/private-function ACL assertions and focused ESLint also passed.

Deployment is an additive, non-destructive database migration. There is no
historical backfill and no applied migration is changed. Roll back application
code through the existing process; retain migrations251–253. Any database correction
must use a reviewed restore-forward migration, preserving original clock,
command and time-log history.

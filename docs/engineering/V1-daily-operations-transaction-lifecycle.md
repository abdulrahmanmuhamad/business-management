# V1 daily operations transaction lifecycle

## Operator workflow

The Operations page defaults both Safe Drops and Payouts to **Active** for the
selected location and business date. Select **Cancelled** to rediscover retained
cancelled records, or **All** to show both states. Each list remains tenant,
location, business-date and current-authority scoped. Selecting **All** never adds
cancelled Safe Drops to the displayed active totals. Generic rows show status but
not private cancellation reasons; authorized detail and history show retained
revision information.

Open an active Safe Drop to use the authoritative actions. A successful correction
keeps the record ID, original author and original server save time, creates one
immutable revision, and refreshes detail, history and both lists. Cancellation
requires a nonblank reason and confirmation, retains evidence and all revisions,
and removes the record from active totals. After cancellation, close detail,
select **Cancelled** or **All**, and reopen the record. A cancelled record cannot be
corrected or reactivated.

If a correction reports a stale current version, refresh and review the current
record before deciding whether to submit a new command. Retrying a lost response
with the same idempotency key and unchanged payload is safe; changing the payload
requires a new key. Validation failures preserve the entered form fields.

## Safe Drop permission matrix

| Actor | Correct before original save +36 elapsed hours | Correct at/after boundary | Cancel |
| --- | --- | --- | --- |
| Original employee | Own record only; exact location, current edit permission and active published/temporary work window | No | Own record only; exact location, active work window and separate current cancel permission |
| Authorized manager/partner | Existing explicit exact-location operations edit authority | No | Existing explicit exact-location operations cancel authority |
| Primary owner | Yes, within selected business | Yes, within selected business | Yes, within selected business |
| Support/platform role | Never by role; support cannot qualify as primary owner | Never | Never by role |

Authority is rechecked inside the mutation transaction before both a new command
and an idempotent replay. Caller-supplied time or authority is not accepted. The
36-hour boundary is measured from the immutable first server save and is not reset
by correction. Cancellation has no new 36-hour restriction.

## Migration, deployment and rollback

`054_v1_transaction_lifecycle.sql` is a forward-only transactional migration. It
adds immutable Safe Drop cancellation/history support and deterministic baseline
revision compatibility without changing migrations 001-053. Existing record IDs,
money, authors, timestamps, business dates, evidence and economic meaning remain
unchanged; replay does not create duplicate effects.

For populated deployment, quiesce writers and create/verify the encrypted recovery
backup before migration. Migration `055_v1_daily_operations_qa_remediation.sql`
is a forward repair: it leaves migrations 001-054 byte-identical, revokes only
provenance-marked generated defaults that conflict with an intentional historical
grant, and fills a missing assignment default independently per feature. A live
052, 053, or 054 backup is validated and restored as its own recorded old head,
never renamed to 055 merely because 055 is the candidate. After applying
migrations, verify exact head 055 before starting web/worker.

Application rollback may restore the previous image only when its schema remains
forward-compatible. Database migrations 054 and 055 are not reversed in place. If recovery
requires pre-054 state, keep writers stopped and restore the separately verified
old-head database and evidence backup as one coordinated set under the existing
human-approved recovery procedure.

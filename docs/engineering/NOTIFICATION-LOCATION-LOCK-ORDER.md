# Notification and PNC location lock order

Hosted PR302 run48185798473 contained one new browser failure: the accountant
cash fixture's first PNC Safe Drop deadlocked with `notification_process_event`.
The canonical PNC setup holds its location row while provisioning the location's
safe. Its large-cash notification then needs an inbox advisory lock. The worker
previously held that inbox lock before its notification insert acquired the
location foreign-key lock. Each transaction could therefore wait for the other.

Migration255 pins the referenced location with `FOR KEY SHARE` before either
canonical fanout helper takes recipient inbox locks. Financial writes already
use that order. The migration changes no source command, recipient decision,
permission, source key, sequence, deduplication, dispatch or immutable history.
Function owners, signatures and private execution permissions remain unchanged.
An exact guarded patch refuses an unexpected prior function definition.

The POS/Void deadlock entries at23:30:48 and23:30:51 in the same captured log
belong to the existing `pos-void-lock-compatibility.test.ts` historical parent
fixtures. Those tests deliberately assert the pre093 failure before checking the
candidate. Migration093 already uses `FOR NO KEY UPDATE` for compatible immutable
report keys, and the later canonical replacement function preserves it. Those
expected historical entries are not additional current defects and are not
changed by255.

The new isolated candidate test pauses ordinary PNC provisioning after the
actual location lock, starts the normal notification consumer, observes its
location wait before any inbox advisory lock, and then lets both canonical
commands complete. It checks the exact40000-cent original, one PNC safe, the
correct other-recipient cash notice and one processed notification attempt.
A second case uses six normal workers and checks unique recipient effects,
sequence uniqueness and unchanged private helper permissions. It never starts
a deliberately failing historical command or retries a deadlocked test.

Pinned PostgreSQL18.6/Node24.21.0/pnpm12.3.4 execution passed both candidate
integration cases (2/2,3.39seconds). Scoped ESLint, the explicit test TypeScript
project and `git diff --check` passed. Hosted CI, final browser and staging
evidence remain required; these local cases do not close those gates.

Deploy through the normal additive migration workflow. A web/worker rollback
retains255 and every existing financial/notification fact. Any database change
after deployment uses a reviewed restore-forward migration.

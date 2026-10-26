# MG-07 notification prerequisite — BM-026

This is the notification slice of FS-07/MG-07, implemented sequentially in the
BM-026 worktree under the user's explicit Foundation/Lead/Ingestion/UI authority.
It is a local candidate, awaiting independent QA. No prerequisite merge is claimed.

Inspection at `560e1aaeb5d4fb5fd643c22ae186fbd5126a4907` found migrations 001–079,
durable outbox deliveries/jobs, protected worker capabilities and real operational,
advance, PNC and schedule producers. It found no notification tables, API routes,
transport, inbox or completed notification handoff. BM-025's FS-07 assessment is
historical evidence, not the reason this prerequisite was considered missing.

Migration `080_bm026_notifications.sql` adds eight executor-only, forced-RLS tables:
`notification_inbox`, `notification_preferences`, `notification_subscriptions`,
`notification_dispatches`, `notification_attempts`, `notification_void_summaries`,
`notification_calendars`, and `notification_void_dirty`. Runtime roles have no
direct table access. Fixed-purpose application and worker capabilities use
`search_path=pg_catalog`; PUBLIC execute is revoked. The existing isolated
`bm_queue_executor` owns the functions; worker membership is not expanded.

Migration `081_bm026_push_session_detach.sql` deactivates
session-detached push bindings while retaining endpoints and dispatch receipts,
so logout does not consume the active-device quota. Migration 080 had already
been applied to the synthetic review database; 081 preserves that applied identity
and review data. The original implementation head, `082_bm026_canonical_notice_dedup.sql`, gives a
live Fuel mismatch priority over the same event's generic correction notice and
suppresses only queued legacy duplicate channel intents. Every inbox, attempt,
accepted and unknown fact is retained. Quiesce notification workers before 082.
All three migrations have populated-upgrade, injected-fault rollback and real-runner
replay tests. Migrations 001–079 remain byte-identical to base.

New outbox routing is transactional with the originating event. Inbox effects and
consumer receipts commit together under SKIP LOCKED delivery claims. Per-recipient
advisory locks and a recipient-local sequence protect deterministic snapshot
pagination without disclosing another recipient's sequence gaps. Canonical source
event/recipient and notification/channel/subscription constraints deduplicate effects.

The advance prerequisite completes missing decision, cancellation and manager
creation producers from immutable advance revisions. New advance envelopes are
normalized to the existing canonical reference-only payload and actual revision
actor; historical events, amounts and reasons are not rewritten or copied.

Void work is queued by committed business-day/POS/sales changes. The calendar
walks one overdue date per call, and dirty work claims one ended day per call.
Existing immutable day clocks override current configuration for that day. Source
changes after a summary append a new summary referencing exact report/sales
identities; unchanged source identities produce no additional effect. No report
publication, financial calculation or BM-027 implementation is introduced.

Application capabilities: `notification_list`, `notification_detail`,
`notification_preferences_command`, `notification_subscription`.
Worker capabilities: `notification_process_event`, `notification_schedule_void`,
`notification_dispatch_claim`, `notification_dispatch_settle`,
`notification_dispatch_healthy`. Helpers remain private.

Delivery is at least once in execution. A committed attempted send whose lease
expires becomes `unknown`; it is not blindly retried. Explicit retryable transport
rejections have three attempts with 2/4/8-second backoff. Accepted means provider
or synthetic capture acceptance, never confirmed reading or device delivery.
Unknown/failed outcomes retain attempt records and degrade enabled delivery health.
Disabling transport leaves queued rows available for later approved configuration.

See [BM-026 acceptance](../acceptance/BM-026.md) for actual validation, limitations,
owner review and rollback. MG-07 reporting/export work remains a separate boundary.

## BM-026 R1 capacity repair

Additive head `083_bm026_push_binding_capacity.sql` preserves migrations 001–082
byte-for-byte. The database subscription command locks tenant + recipient before
endpoint/row locks and resolves current authority again after waiting. An executor-owned
AFTER trigger enforces ten active bindings for inserts, inactive-to-active transitions
and recipient moves. Active updates/replay and disabling remain available even for a
legacy over-limit recipient. No legacy binding is deleted or automatically disabled;
explicitly disable enough devices before any further activation.

Growth uses READ COMMITTED, the existing application transaction isolation. Fixed
snapshot transactions receive BM409 on growth rather than risk a stale count; active
updates and disabling remain permitted. BM422 remains the capacity error. No HTTP,
event or transport contract changes. Application/worker table grants and the reviewed
historical restore allowlist are unchanged. See the R1 addendum in the acceptance
report for executable parent reproduction, concurrency and migration rollback proof.


Approved R1 prerequisite head `084_bm026_notification_detail_current_day.sql`
repairs the parent's correction-detail/read path: the current operation revision
owns `business_day_id`; the header owns `current_revision_id`. The replacement
function joins those authoritative identities, retaining both recipient/source
authorization checks, function ownership/ACL and all historical rows. Migrations
001–083 remain byte-identical. A deterministic migration/HTTP regression exercises
a correction moved to another business day, read/unread replay and rollback.

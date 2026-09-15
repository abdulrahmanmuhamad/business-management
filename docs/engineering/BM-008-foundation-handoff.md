# BM-008 Foundation database/security handoff

Status: Foundation implementation plus the BMF-QA-001/BMF-QA-002 remediation and final BMF-QA-003 canonical-payload remediation are implemented on `codex/m1-evidence-foundation`; pending independent QA/Lead review. This is only the Foundation-owned database/security prerequisite requested by BM-008. It adds no HTTP route, byte streaming, storage adapter, content sniffer, parser/OCR behavior, scheduling, operations domain, provider, or deployment.

## Requirements and scope

This handoff implements the database prerequisites for BM-008 and the AT-10, AT-27, AT-28, and AT-30 prerequisites while retaining the merged BM-007 and MG-02 R1-R5 boundaries. The concrete consumer request is `docs/engineering/BM-008-foundation-request.md` from candidate commit `651eaea06acfdd6caf962ad76b9f92c85044fb2f`; migrations 001-018 remain byte-for-byte equal to base `99f0c8fb866821faca339244e337680436684932`.

BM-009 remains a separate dependency. Employee evidence intake is still denied even if an employee is given an evidence grant: no published/temporary assignment or responsible-report context is fabricated. Owner, partner, and explicitly delegated manager paths do not depend on BM-009.

## Authoritative intake and content

`bm.evidence_intake_declarations` is an immutable, tenant-owned, FORCE-RLS record keyed by `(tenant_id, evidence_id)`. It contains exactly the requested declaration metadata: original filename, declared media type, declared exact byte size, declared lowercase SHA-256, creating actor, and creation time. Composite foreign keys bind the declaration to the same evidence identity and creator. It has no raw bytes, filesystem path, public URL, or caller-selected object key.

`bm.start_evidence_intake(...)` derives tenant, actor, and optional support grant from the mediated application transaction. It checks an active identity, exact location, evidence/create/field authority, and support mode/scope when present; then atomically reserves the existing command idempotency key, creates an `awaiting_content` evidence identity, creates its declaration, writes attributed audit history, and completes the stored result. It deliberately emits no content-less `evidence.accepted.v1` event.

`bm.commit_evidence_content(...)` locks the evidence and declaration, rechecks authorization, expected metadata version, next object version, declaration digest and byte size, and the canonical provider/key constraints. In one transaction it inserts one immutable object-version row, advances the head by exactly one, moves the evidence to `quarantined`, records user/support-attributed audit history, emits the fixed internal verification event and delivery, creates the async operation, and completes idempotency. The application supplies metadata for bytes it actually validated; PostgreSQL stores no bytes and does not claim object/database atomicity.

Migration 022 serializes successive heads at this producer boundary. After the evidence row is locked and an identical completed idempotency replay is returned, a new content commit is rejected with the existing active-verification conflict whenever the authoritative operation for the current object head is `queued` or `running`. `queued` includes an unenqueued/pending job and a retryable job; `running` includes a leased or reclaimable attempt. `succeeded`, `needs_attention`, and `failed` are terminal and do not prevent the next monotonic object version. A rejected commit rolls back the reserved idempotency row and creates no version, head, operation, audit, or outbox row.

The existing lifecycle guard remains fail-closed. Runtime table DML cannot change evidence lifecycle or versions. The only added application transitions are:

- `bm.quarantine_evidence_content(...)`: current `clean` content to `quarantined`, with one of `INTEGRITY_RECHECK_REQUIRED` or `MANUAL_REVIEW_REQUIRED`.
- `bm.reject_evidence_content(...)`: current content-bearing `clean`/`quarantined` evidence to `rejected`, with one of `MALFORMED_CONTENT`, `UNSUPPORTED_CONTENT`, or `SECURITY_POLICY`; active verification prevents this transition.

There is no generic state setter. Rejected evidence cannot be resurrected; a selected head cannot become null or move backward; version rows and declaration/reconciliation history cannot be updated or deleted.

All application mutations use the existing `bm.idempotency_records` architecture. The canonical JSON command body is SHA-256 hashed in PostgreSQL. Same actor/tenant/operation/key/body returns the stored result; the same key with any changed canonical field conflicts. Version, audit, outbox, delivery, operation, and result completion share the mutation transaction.

## Permission and support boundary

`evidence` is the only added permission feature. Existing active primary-owner/partner role templates receive an unambiguous forward-migration backfill; future role templates use the same feature set. A tenant-wide evidence grant may delegate only an explicit location-scoped subset for evidence. Effective SQL authority follows the BM-007 grant chain, membership state, manager location assignment, time bounds, action, and field. A role label by itself grants no evidence access; employees remain denied pending BM-009.

Evidence RLS now distinguishes ordinary actors and explicit support:

- ordinary access requires a current active identity and effective evidence permission for the exact row location/action/field;
- READ_ONLY support may read/export only an approved exact tenant/location/feature/action/field scope and its transaction is read-only;
- FULL support may perform only the explicitly approved evidence actions and fields in the exact location;
- support validity is database-time half-open `[starts_at, ends_at)`, and expired or revoked grants deny the next authoritative statement;
- platform-administrator status alone grants nothing, and there is no protected-owner, impersonation, or generic support bypass.

Audit rows now support constrained `user`, `support`, and `service` attribution. Support mutations retain the actual administrator actor and support grant; worker results retain the authenticated service principal.

## Real verification queue

Newly produced internal events are fixed at `internal.evidence.verify.v2` with `schema_version = 2`. Their closed JSON payload contains exactly `evidence_id` and `evidence_object_version`; the latter is a canonical decimal JSON string equal to the locked authoritative object head. It cannot contain raw bytes, paths, credentials, lease capabilities, tenant authority, worker identity, or a handler selector. The frozen public event catalog is unchanged.

Migration 023 corrects the ingestion boundary that migration 022 could not close: JSONB normalizes number lexemes such as `1e3` to `1000` before later validation. V2 requires JSON type string, exact positive-decimal spelling `[1-9][0-9]*`, and `pg_input_is_valid(value, 'pg_catalog.int4')` before the only cast. The accepted database range is exactly 1 through 2147483647. Zero, negative, signed, leading-zero, fractional, exponent, whitespace, empty, overflow, huge strings, raw JSON numbers, null, boolean, array/object, and extra-field inputs take the fixed malformed-delivery quarantine path without SQLSTATE 22003 and without creating a job/effect.

After validation and authoritative evidence/operation matching, the v2 event maps to the existing fixed `internal.evidence.verify.v1` durable job with handler version 1. This preserves worker compatibility: its numeric payload is generated from the validated typed database value and immutable relational columns, never used to recover or trust a source JSON lexeme. Existing legitimate v1 events/jobs remain drainable and are not rewritten; v1 is legacy-only, and historical JSONB cannot reveal whether stored numeric `1000` originated as `1000` or `1e3`.

A narrow SECURITY INVOKER outbox trigger rejects direct `bm_app` inserts for both reserved verification event types while preserving unrelated application outbox events. The reviewed fixed-search-path SECURITY DEFINER content command, owned by the NOLOGIN queue executor, derives the v2 string from the locked authoritative head returned by the database and remains the only normal producer. No GUC is accepted as internal provenance.

The four new worker entry points are:

1. `queue_enqueue_next_evidence_verify()`
2. `queue_claim_next_evidence_verify_job(integer)`
3. `queue_settle_evidence_verify_success(uuid, integer, uuid, integer, text, text, bigint, text)`
4. `queue_settle_evidence_verify_failure(uuid, integer, uuid, integer, text)`

They are fixed-search-path SECURITY DEFINER routines owned by the NOLOGIN queue executor. The authenticated worker selects no tenant, type, handler, principal, table, or resulting state. Enqueue locks the next eligible delivery and converges event replay on one job/receipt/effect. Claim commits before processing, derives all tenant/evidence/object/declaration metadata from locked rows, creates an attempt, and returns a fresh opaque UUID capability with a bounded half-open lease. The claim contains only immutable object identity and bounded verification metadata needed by the fixed handler.

Claim now performs a bounded scan of at most 100 eligible rows. A verification job is stale when its locked evidence is no longer the same quarantined authoritative head/metadata version, its immutable version/declaration scope is incomplete, its operation identity/state is incompatible, or its closed payload no longer matches the authoritative job columns. Stale pending work receives one closed internal retirement attempt; stale retryable work preserves its completed attempts; stale expired-running work closes the open attempt. In every case the job becomes `quarantined`, active capability fields are cleared, and any still-active operation becomes `failed`, all with bounded `VERIFICATION_SUPERSEDED` diagnostics and a service audit. No consumer effect or accepted event is fabricated and the current evidence head/lifecycle is unchanged. The scan then continues, so stale Tenant A work cannot block later valid Tenant B work; after 100 retirements the poll returns a bounded quarantine result and the next poll continues from different rows.

Success settlement re-locks the current job, attempt, lease, evidence head, immutable version, and declaration. It derives `clean`, `quarantined`, or `rejected`: missing objects and size/hash mismatches can never become clean; declared/stored/detected media mismatch remains quarantined. It atomically records the effect, attempt/job/operation outcome, evidence lifecycle, service audit, and `evidence.accepted.v1`. Failure settlement derives capped exponential retry or terminal quarantine from the stored attempt limit; the caller cannot choose the outcome. Expired/reclaimed/stale capabilities return no settlement authority.

`bm_worker` retains zero table and sequence privileges. It can execute only the reviewed queue commands. `bm_app` has no delivery SELECT, raw queue mutation, consumer-effect INSERT, evidence lifecycle UPDATE, or evidence-version INSERT. Active capabilities remain visible only in the successful mediated claim result.

## Operation and reconciliation

`bm.evidence_async_operations` is a small tenant/location/evidence-owned status record for the frozen operation projection. It is linked to the commit idempotency record and immutable object version, then to the derived verification job. State remains limited to queued/running/succeeded/needs_attention/failed. Successful verification is `succeeded`; reviewed content quarantine is `needs_attention`; handler/lease terminal failure is `failed` with its existing code; stale work is unambiguously `failed` with `VERIFICATION_SUPERSEDED`. `bm.get_evidence_operation(...)` returns the bounded projection only after current original-actor create authority or current permitted evidence view/support authority is rechecked.

`bm.evidence_object_reconciliation_markers` is immutable, bounded metadata for an application-observed canonical private object whose DB commit may be uncertain. It records provider/key, object version, observed size/digest, optional provider object version, actual actor/support attribution, audit, and idempotency. The authorized list command derives `unlinked_private_object`, `linked`, or `identity_conflict` by comparing committed immutable version identity. It does not delete or share an object.

## Migration, configuration, and rollback

Forward order:

1. `019_evidence_intake_authority.sql`
2. `020_evidence_content_commands.sql`
3. `021_evidence_verification_queue.sql`
4. `022_evidence_verification_queue_poisoning_remediation.sql`
5. `023_evidence_verify_canonical_payload.sql`

Migration tests prove clean 001-023, unchanged replay/checksums, byte preservation of 001-022 from the BMF-QA-003 starting SHA, and seeded no-reset upgrades. The 001-021 remediation fixture still drains stale/poison work, and an exact 001-022 fixture preserves legitimate pending/retryable v1 events, jobs, deliveries, receipts, effects, and attempts byte-for-byte before those rows drain through 023. A pre-019 evidence row receives no fabricated declaration; only unambiguous active owner/partner permission templates are backfilled.

No new package, environment variable, secret, provider, or public contract is required. Deployments must apply 019-023 before BM-008 uses these package commands. Rollback is a reviewed compensating forward migration after stopping new BM-008 writers/workers; never edit 001-023, delete history, move heads backward, expose private objects/capabilities, or re-enable untrusted v1 production.

## Exact BM-008 resume handoff

After Lead/QA approves and merges this prerequisite, BM-008 should rebase onto that merge and replace its safe 503 boundary with the typed `@bm/database` intake/content/operation/reconciliation and verification-queue calls. BM-008 remains responsible for HTTP envelopes, authentication/session mapping, streamed actual-byte validation, private storage writes/opens, MIME detection, compensation policy, handler implementation, download reauthorization, and user-visible errors. It must keep employee/responsible-shift intake fail-closed until BM-009 supplies the frozen schedule context.

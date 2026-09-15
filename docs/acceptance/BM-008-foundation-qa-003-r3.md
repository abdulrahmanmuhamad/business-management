# BM-008 Foundation BMF-QA-003-R3-01 recovery evidence

Date: 2026-09-14

Branch: `codex/m1-evidence-foundation`

Starting SHA: `9589abb86bd675c8b3833fd5596a11fa457554b3`

Approved base: `99f0c8fb866821faca339244e337680436684932`

Related partial BM-008 application reference: `651eaea06acfdd6caf962ad76b9f92c85044fb2f` (not modified or applied)

Task: `BMF-QA-003-R3-01` only. Lead and independent-QA approval remain required before merge. Human approval remains required before release.

## Root cause and recovery architecture

Migration 023 correctly rejected a v2 payload whose string version was `"1e3"`, but the malformed event occupied the outbox aggregate/type uniqueness identity. Quarantining its delivery created no durable job and left the authoritative verification operation `queued`. A second v2 event for the same evidence metadata revision then collided with the preserved malformed event (`23505`), while a new content version remained correctly blocked by the active operation (`55000`).

Migration `024_evidence_verify_operation_recovery.sql` adds two nullable, immutable outbox attribution columns: `recovery_operation_id` and `recovery_source_event_id`. Foreign keys bind them to the existing verification operation and original outbox event. The old aggregate event uniqueness is retained for every ordinary event through `UNIQUE NULLS NOT DISTINCT`; one attributed recovery may coexist with the original malformed v2 event. Separate partial unique indexes permit at most one recovery per operation and one recovery per malformed source.

The fixed `queue_enqueue_next_evidence_verify()` command now:

1. quarantines the malformed delivery without changing its event or payload;
2. locates the operation from the trusted event envelope and authoritative evidence/operation rows;
3. recovers only an active, current, quarantined evidence head whose queued operation has no job or other processable canonical work;
4. creates one attributed v2 event for that same operation using `evidence_object_version::text`;
5. lets the next normal enqueue/claim/settle path create and process the existing fixed v1 durable job shape;
6. discovers an already-stranded migration-023 operation when the normal enqueue scan is otherwise idle;
7. retires stale authority with `VERIFICATION_SUPERSEDED`; and
8. bounds an authoritative but internally impossible running-without-job recovery as `failed` with `VERIFICATION_RECOVERY_FAILED`.

No caller supplies a replacement payload, tenant, operation state, handler, or service identity. No new worker entry point or generic state mutator exists. The application cannot set recovery attribution because its reserved v1/v2 insertion guard rejects the event first, and it retains no queue-table or operation-update capability.

## Exact same-operation result

The real PostgreSQL regression creates evidence `E`, object version `1000`, metadata revision `2`, and operation `O`. It inserts a v2 event for that exact envelope with `evidence_object_version: "1e3"`.

After the first normal enqueue poll:

- the original malformed delivery is `quarantined`, attempt count `1`;
- its event still contains `"1e3"`;
- it has zero durable jobs and zero consumer effects;
- operation `O` remains `queued` because one processable canonical recovery delivery exists;
- exactly one recovery event points to `O` and the malformed source event;
- the recovery payload contains the same `E` and canonical string `"1000"`;
- there is still exactly one operation for `E`/version `1000`.

The original completed content command replays to its stored result and same operation identity. A V1001 command while recovery is active returns the intended `55000` active-verification conflict without partial state. The recovery event then enqueues one job, one receipt, and one enqueuer effect. Claim and successful settlement add one attempt and one worker effect, move the same operation to `succeeded`, and move the evidence to `clean`. Counts before V1001 are: one operation, one recovery delivery, one job, one receipt, one attempt, and two effects on the recovery event. No `23505` escapes. After settlement, V1001 commits successfully and creates the expected new version/operation.

Ten real two-session PostgreSQL races against ten independently stranded version-1000 operations each produced exactly one recovery event, job, receipt, and enqueue effect; the peer poll returned idle. Every malformed delivery remained terminal once, every recovery settled, and no duplicate, deadlock, unique-violation leak, or stranded operation occurred.

Same-tenant and cross-tenant tests place valid work behind Tenant A's malformed delivery. Both the valid work and Tenant A recovery enqueue, claim, settle, and reach `succeeded`. A Tenant A recovery cannot poison later work.

Raw numeric `1e3` remains JSONB numeric `1000` and is rejected by v2's string check. Its malformed source produces no job; the trusted recovery payload is canonical string `"1000"`. The full noncanonical, overflow, 5000-digit, invalid-range, and JSON-type matrices remain bounded without an uncaught cast exception. Historical v1 work remains drainable and new trusted content work still emits v2.

## Migration and security evidence

The migration suite creates an exact 001-023 database containing the stranded version-1000 operation plus legitimate v1 history, normal v2 work, jobs, attempts, receipts, operations, and effects. Applying 024 does not delete, rewrite, or relabel any seeded row. A normal worker enqueue discovers the strand, creates canonical `"1000"`, and settles the same operation. Clean 001-024, 001-023 upgrade, older upgrade paths, replay, CRLF/LF identity, and checksum tests pass. Migrations 001-023 are byte-identical to starting SHA `9589abb86bd675c8b3833fd5596a11fa457554b3`.

`bm_queue_executor` remains NOLOGIN. The replaced function remains fixed-search-path SECURITY DEFINER, schema-qualified, and owned by that executor. PUBLIC and `bm_app` execute are revoked; `bm_worker` alone executes the existing fixed command and retains zero table/sequence privileges. There is no dynamic SQL, caller-selected tenant, caller-selected handler, GUC authority, payload-selected operation, exposed capability, credential, or secret. The public OpenAPI, schemas, examples, event catalog, and public function signatures are unchanged.

## Validation ledger

| Command / group | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | Restricted run hit Windows access denial while replacing dependency links; approved host retry PASS, lockfile unchanged and already current |
| `corepack pnpm env:check` | PASS |
| `corepack pnpm dev:infra` / `db:init:local` | Restricted run could not inspect host infrastructure; approved host retry PASS, retained data |
| `corepack pnpm db:migrate` / `db:migrate:test` | PASS: 001-023 unchanged; 024 applied/replayed unchanged |
| `corepack pnpm lint` | PASS |
| `corepack pnpm typecheck` | PASS |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 bindings, 80 examples |
| `corepack pnpm test:unit` | PASS: 8 files, 131 tests |
| focused canonical/recovery/lexical group | PASS: 9 tests |
| focused BMF-QA-001 authority group | PASS: 6 tests |
| focused support/security group | PASS: 5 tests |
| focused Foundation evidence file | PASS: 1 file, 41 tests |
| focused migration-024 upgrade | PASS: 1 test |
| full migration file | PASS: 1 file, 25 tests |
| `corepack pnpm test:integration` standalone | PASS: 9 files, 191 tests |
| temporary ignored adversarial probe | PASS: 1 exact same-ID test; probe and temporary config removed afterward |
| `corepack pnpm build` | BLOCKED by host resource exhaustion: the Codex PowerShell tool host held about 27 GB committed/5 GB resident; parallel, serial, Turbopack, and Webpack attempts were denied allocations. No source diagnostic was emitted. |
| `corepack pnpm test:e2e` | BLOCKED because the interrupted build left no valid `.next` production build; the readiness wait timed out |
| `corepack pnpm check` | BLOCKED by the same host exhaustion. It passed env/lint/type/contracts and 131 unit tests, then host pressure crashed PostgreSQL/Vitest workers during the repeated integration stage. PostgreSQL was restarted and migrations revalidated afterward. |
| `git diff --check` | PASS before documentation commit; final result is recorded in the handoff |

The standalone database gates completed successfully before the host resource incident. Build, browser, and aggregate gates must be rerun on a healthy host before this branch is merge-ready; the failed resource-bound runs are not represented as code failures or as passes.

## Scope, rollback, and readiness

Changed schema: two outbox recovery-attribution columns, two foreign keys, one check, replacement aggregate uniqueness, and two narrow partial unique indexes. Changed internal command implementation: `queue_enqueue_next_evidence_verify()` only; its signature and ACL are unchanged. Public API/events: none. Configuration/environment/packages/lockfile: none. Migration need: apply 024 after 023. Rollback is forward-only: once recovery events exist, an older schema/function cannot safely represent them; rollback requires a reviewed forward migration that preserves those events and their attribution.

No BM-008 HTTP route, streaming, storage adapter, MIME sniffing, OCR, POS, PNC, scheduling, timekeeping, operations, payroll, finance, BM-009 work, production provider, external account mutation, deployment, merge, or push was performed.

The code-level final blocker is remediated in local database evidence. BM-008 application work is not yet cleared to resume from this task because the host-resource-blocked build/E2E/aggregate gates and Lead/independent-QA approval remain outstanding.

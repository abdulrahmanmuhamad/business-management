# BM-008 Foundation BMF-QA-003 remediation evidence

Date: 2026-09-14

Branch: `codex/m1-evidence-foundation`

Starting SHA: `2d8ce260d9a415271a9ca9620f151175b40bed1c`

Approved base: `99f0c8fb866821faca339244e337680436684932`

Related partial BM-008 application reference: `651eaea06acfdd6caf962ad76b9f92c85044fb2f` (not modified)

Scope: BMF-QA-003 only, plus required BMF-QA-001/BMF-QA-002, queue-security, capability, support-policy, migration, and full-gate regressions. Lead and independent QA approval remain required before merge; human approval remains required before release.

## Root cause and corrected boundary

The legacy `internal.evidence.verify.v1` event stored `evidence_object_version` as a JSON number. PostgreSQL JSONB normalizes numeric lexemes, so a raw `1e3` becomes numeric `1000` before `->>`, a regular expression, `pg_input_is_valid`, or an integer cast can inspect its original spelling. No post-JSONB numeric regular expression can recover that lost lexical provenance.

Migration `023_evidence_verify_canonical_payload.sql` introduces the internal `internal.evidence.verify.v2` event. Its closed payload contains exactly:

```json
{
  "evidence_id": "11111111-1111-1111-1111-111111111111",
  "evidence_object_version": "1000"
}
```

The v2 version is a JSON string. The enqueuer requires the exact two-key object, canonical aggregate UUID string, JSON string type for the version, lexical form `^[1-9][0-9]*$`, and complete PostgreSQL `int4` input validity before its only cast. JSONB therefore preserves `"1e3"` as `"1e3"`; raw numeric `1e3` remains JSON type `number` and is rejected before conversion.

The reviewed content command locks the evidence, validates the next immutable object version, updates the authoritative evidence head, captures `current_object_version` with `UPDATE ... RETURNING`, and serializes that authoritative integer as decimal text. No document content or request payload supplies the internal version string, tenant, handler, service, lease capability, path, actor, or execution choice.

## Event-to-job mapping and compatibility

New work uses v2 events with `schema_version = 2`. After canonical-string validation and authoritative evidence/operation matching, v2 maps to the existing fixed `internal.evidence.verify.v1` durable job with `handler_version = 1`. This is deliberate worker compatibility: the job's numeric JSON value is regenerated from the validated PostgreSQL integer and checked against immutable relational columns; it is not used to infer an untrusted source lexeme. The job payload remains closed to `evidence_id` and `evidence_object_version`, with a fixed registry and no payload-selected handler.

Historical v1 events/jobs/receipts/attempts are not deleted, rewritten, or relabeled. The producer emits only v2 after 023. Existing legitimate v1 work remains drainable through the reviewed legacy branch; malformed v1 work retains the existing quarantine behavior. Because JSONB already destroyed historical v1 numeric spelling, migration 023 does not claim to reconstruct whether stored numeric `1000` originated as `1000` or `1e3`.

## Reserved producer authority

The application retains general outbox INSERT required by the architecture. A narrow `BEFORE INSERT` trigger rejects direct `bm_app` creation of `internal.evidence.verify.v1` and `internal.evidence.verify.v2` with SQLSTATE `42501`. The trigger is SECURITY INVOKER, fixed-search-path, owned by the NOLOGIN queue executor, and has PUBLIC/application/worker execute revoked. The application runtimes cannot assume the queue-executor role. The reviewed SECURITY DEFINER `commit_evidence_content` command runs as that trusted principal and continues to create v2, while an unrelated application outbox event still inserts successfully. No GUC is trusted as provenance.

## Adversarial and regression results

Using real authoritative object-version rows, the focused Foundation suite proves:

- canonical strings `"1"`, `"42"`, `"1000"`, and `"2147483647"` enqueue;
- authoritative version 1000 plus `"1e3"` quarantines with zero job, enqueue effect, or verification effect, and canonical `"1000"` then processes successfully;
- raw numeric `1e3` is observed as JSONB numeric `1000` but rejected because v2 requires a string;
- `"0"`, `"-1"`, `"+1"`, `"01"`, `"0001"`, `"1.0"`, `"1.5"`, `"1e3"`, `"1E3"`, leading/trailing space, empty, overflow, and a 5000-digit string quarantine without SQLSTATE `22003`;
- raw JSON numeric `1e3`, `1000`, `0`, `-1`, `1.5`, plus null, boolean, array, and object values quarantine;
- extra authority, identity, handler, capability, credential, path, bytes, base64, SQL/tool-like, and unknown fields quarantine;
- malformed earliest same-tenant and cross-tenant deliveries terminalize once and later canonical work progresses;
- concurrent malformed/canonical enqueue produces one quarantine, one job, one receipt, one enqueue effect, no duplicate, deadlock, or poison loop;
- direct application v1/v2 creation is denied, trusted content commit creates v2, and unrelated application outbox creation still works.

The migration suite creates an exact 001-022 database with legitimate pending v1 delivery, retryable v1 job, receipt, consumer effect, and completed attempt. Applying 023 changes none of those rows; both pending and retryable work drain successfully afterward, and the next trusted producer emits only v2. The pre-existing BMF-QA-001 stale pending/retryable/expired-running remediation, cross-tenant claim progress, `VERIFICATION_SUPERSEDED`, BMF-QA-002 oversized/range handling, worker ACLs, lease confidentiality/reclaim, fixed SECURITY DEFINER ownership, support grants, and evidence permissions remain green.

## Validation ledger

| Command | Result |
| --- | --- |
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | Restricted run blocked by Windows access denial while replacing dependency links; approved host retry PASS, lockfile unchanged and already current |
| `corepack pnpm env:check` | PASS |
| `corepack pnpm dev:infra` | Restricted run could not inspect/start host infrastructure; approved host retry PASS, retained data |
| `corepack pnpm db:init:local` | PASS on approved host execution, retained data |
| `corepack pnpm db:migrate` | PASS: 001-022 unchanged, 023 applied |
| `corepack pnpm db:migrate:test` | PASS: 001-022 unchanged, 023 applied |
| `corepack pnpm lint` | PASS |
| `corepack pnpm typecheck` | PASS |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 bindings, 80 examples |
| focused durable-job payload suite | PASS: 1 file, 22 tests |
| focused Foundation suite | Initial fixture run: 36 passed/2 failed; corrected unique-revision and typed JSON fixture; final PASS: 1 file, 38 tests |
| focused migration suite | PASS: 1 file, 23 tests |
| focused BMF-QA-003 remediation selection | PASS: 14 tests, 24 skipped |
| focused BMF-QA-001 stale-work selection | PASS: 4 tests, 34 skipped |
| focused support/authorization selection | PASS: 7 tests, 31 skipped |
| `corepack pnpm test:integration` | Final aggregate PASS: 9 files, 186 tests |
| `corepack pnpm build` | PASS |
| `corepack pnpm test:e2e` | PASS: 8 Chromium tests |
| temporary ignored adversarial probe | Initial bespoke run selected residual prior-test work; after explicit drain it passed. Final exact-authority selected rerun PASS: 4 tests covering matching version-1000 string exponent rejection, raw numeric exponent rejection, canonical 1000, and same-/cross-tenant progress; probe/config removed |
| `corepack pnpm check` | PASS: lint/type/contracts, 131 unit tests, 186 integration tests, build, and 8 Chromium tests |
| `git diff --check` | PASS before implementation/test commits; final post-documentation run recorded in the final report |

## Security, migration, and scope review

Migrations 001-022 are byte-identical to the starting SHA. Migration 023 is forward-only and performs no data rewrite. Clean 001-023, exact 001-022 upgrade, and replay/checksum paths pass. The frozen public OpenAPI, schemas, examples, and event catalog are unchanged.

`bm_worker` retains zero table and sequence privileges. Application and worker capability confidentiality, opaque leases, expiry/reclaim, tenant/service GUC non-authority, fixed function ownership, PUBLIC execute revocation, and raw queue-mutation denial remain intact. Migration 023 adds no dynamic SQL, caller-selected handler, secret, credential, provider, environment variable, package, or lockfile change.

No BM-008 HTTP route, streaming, storage adapter, MIME sniffing, OCR, POS, PNC, scheduling, timekeeping, operations, payroll, finance, BM-009 work, external integration, deployment, push, merge, or production/external-account action is included.

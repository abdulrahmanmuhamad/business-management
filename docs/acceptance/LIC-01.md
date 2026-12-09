# LIC-01 — License records, renewal approach and email/app reminders

Date: 8 December 2026. Pull request: https://github.com/abdulrahmanmuhamad/business-management/pull/301

## Combined integration checkpoint

The final database slice is `07cf4d3f9609b4cb0af4836f60ee382ff26d868b`, based on published309 `2eae4106`. Contiguous migrations001–259 and153/153 real PostgreSQL cases passed across12 files, including original license cases, retained-original archive coverage, tenant isolation, queue privileges and the reproduced PNC/reminder lock inversion. Scoped lint and database/test types passed. The application/contract composition separately preserves exactly five new license operations, five schemas and one added notification kind in two DTOs. The final composed contract validator passed all426 served operations,19 event bindings,212 schema examples and59 semantic examples, including exact code-level agreement. Focused license/export/enrollment contract tests passed55/55, maintained repair and web typechecks passed, and scoped lint/diff checks passed. Current full hosted checks, composed browsers, exact merged source and staging remain required before release acceptance. SMS remains outside this phase.

## Scope and behavior

The location Documents area links to Licenses & permits. Owners/partners and authorized managers upload a PDF/JPEG/PNG/WebP original or enter fields manually. Printed information is a review candidate until confirmed. The record preserves the exact license number, issuer, issue/effective/expiration dates, explicit no-expiration, licensed business/address and notes.

**Renewal approach** is user-entered: instructions, online/in-person/other method, HTTPS website and office address. AI reading never supplies or replaces these fields. Original preview and download remain beside the review form; source and old record versions remain permission-protected.

Users choose zero to three distinct reminder offsets and local times, with explicit authorized recipients and independent email/app channel selection. The offered defaults are 30, 15 and 7 days at 09:00. Draft renewals leave the current license/reminders in force. Confirmed renewals replace the current cycle; metadata-only changes do not falsely resolve an existing expiry warning. Acknowledging a notice is not a renewal.

## Original branch evidence

The results below belong to the original unmerged license branch using migration246. They are retained as historical evidence, not relabeled as verification of the later combined schema. The integration record distinguishes the new concurrency, archive, contract and release checks.

## Evidence executed

| Check | Actual result |
|---|---|
| Frozen installation | Passed; existing lockfile and included package store, no dependency changes. |
| Pinned environment validation | Passed with Node 24.21.0 and pnpm 12.3.4; worker explicitly disabled outside the browser runner. |
| Package type checks and repair tests | Passed all workspace type checks sequentially, then `pnpm typecheck:repair-tests`. |
| Changed-file ESLint | Passed across web, worker, database and new test files; hosted full lint is also required. |
| Initial targeted unit gate | 80/80 passed for reader, worker, HTTP validation, runtime fairness/backoff/detached reading and request rules. Subsequent frozen-contract/notification/request boundary checks: 62/62 passed after fetching required historical Git objects and explicitly reviewing the five added license operations. |
| Final focused unit/contract gate | 89/89 passed across seven files, plus complete OpenAPI validation and all 415 served operations matching the generated contract. |
| Release head and recovery checks | 62/62 passed across staging deployment, historical restore wrapper and daily-operations release remediation tests. Candidate 246 is strict; 245 remains recovery-readable without expanding historical restore approval. |
| License database acceptance | Fresh migrations 001–246; 16/16 real PostgreSQL tests passed. |
| Quiet combined database regression | 24/24 passed: 16 license, six notification-routing and two notification-timing tests, with original deadlines unchanged. |
| Default production build | Passed using pinned Node and the normal Turbopack build. Resource-only environment controls limited CPU/thread pools and Node heap in the shared workspace. |
| Existing Documents browsers | 2/2 passed: folders/upload/private visibility/archive/viewer and replay after access loss. |
| New license browsers | 2/2 passed, including phone-width layout and desktop evidence. |
| Observed license API traffic | 54 observed = 54 schema-validated, zero exemptions/incomplete/failures; 11 operations, 52 JSON replies and seven accepted request bodies. |

Browser scenarios cover manual confirmation, leading-zero license number, online/in-person renewal instructions, custom reminder offsets/time and selected channels, history loading, draft renewal/resume across reload, current record preservation, retained original download, synthetic extraction while typing, preservation of renewal instructions when applying the reading, unsent state restoration, original-version conflict after another tab saves, explicit comparison/reload, employee/cross-tenant denial and immediate manager revocation.

Database scenarios cover recipient/source visibility, immutable original retention, archived-source receipt replay, stale extraction after human changes, renewal history and pending queue invalidation, no-expiration and invalid dates, idempotency conflicts, exact DST/calendar conversion, email/app fanout with operational email fallback disabled, provider acceptance/unknown outcomes, recovery after many unconfigured attempts, and revocation between claim and dispatch.

## Validation limitations and release gate

All provider tests used mocks or synthetic local fixtures. No real document was sent to Haiku during acceptance; no live email, push or SMS was sent. Provider acceptance does not prove device delivery or reading. Actual configured-provider rehearsal remains separate from synthetic evidence. The subsequent inactive Twilio transport passed 56 mock-fetch tests plus package typecheck/build and ESLint; it is not wired into the running application's channels.

Early local runs hit resource contention and two label-selector issues; final license browsers and the quiet notification regression passed after correction. A broad local unit attempt was stopped after failures in pre-existing historical release-wrapper suites; the release-head update reran those suites successfully, including a scoped test-fixture lifecycle lock for environments without `/run/lock`. Production locking is unchanged. A webpack fallback failed on the existing PDF worker ESM path; the normal Turbopack production build passed. Initial hosted unit validation correctly rejected the old frozen contract fingerprint; the new reviewed fingerprint and exact five added operations are now recorded without weakening protection of old operations.

Hosted full CI, independent review, merge identity and exact staging deploy/health results must be recorded before claiming a staged release. No production deployment or live messaging activation is part of this acceptance record.

## Deployment and rollback

The original branch candidate head was `246_location_licenses.sql`. Integration preserves the existing onboarding246 migration and derives the final approved head from the complete contiguous tracked source inventory. Build, migration verification, backup manifests and recovery records must retain their exact source identities. Apply the complete inventory before new web/worker startup. License metadata is in the coordinated database backup and originals use the existing private object store included in the coordinated file backup.

Retain the additive schema, history, queue receipts and originals on rollback. An older application record with a different migration head must not be relabeled or promoted by the rollback wrapper. Prepare a compatible forward remediation if necessary. SMS remains disabled and is a separate follow-up; its sender, phone/consent storage, authenticated callback receiver and live rehearsal are not claimed complete here.

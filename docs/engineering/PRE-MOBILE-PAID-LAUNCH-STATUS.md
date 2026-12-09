# Pre-mobile and paid-web launch evidence

## Incremental verification — December 8, 2026

This update supersedes older candidate facts below; historical intake facts are
retained as history. Full program acceptance is still open.

| Requirement | Implementation / verification | Commit / PR | Staging / operational evidence | Remaining gate | Responsible person / next action |
|---|---|---|---|---|---|
| A + B web/recovery batch | Reviewed integration preserving current main; PR and merged-main required quality gates succeeded | #304; merged `57ea333bce97c7c3f2342d604b8563cd188a3821`; PR CI 48176632297, main CI 48182440006 | Receive 48191413379, build 48191674807 and preflight 48194067911 succeeded; deployment 48194725757 in progress, health not yet verified | Exact staged release plus remaining FX-06 matrix and independent final review | Release lead continues supported staging sequence |
| SV-01 + SV-05 database foundation | Verified enrollment, atomic provisioning, default-unlimited customer budgets and accountant resource context implemented; focused real DB coverage and hosted checks retained | #297, #302–305 | No new migrations deployed yet | Runtime enrollment UI, lifecycle/billing enforcement, full quota producer coverage and capacity measurements | Foundation + lead continue engineering |
| SV-02 / SV-05 export admission | Six existing download families use shared customer admission. Normal business switching reproduced an initial split lease/charge mismatch; corrected admission binds canonical customer/access and acquires/charges in one transaction. Fresh PostgreSQL: 27/27; focused unit/contracts: 28/28; independent superset: 34/34; web/test types, lint, diff check pass | #307; binding source `4739894d` + `de116f1e` independently approved, publication pending stream fix | Not deployed; no customer disclosure observed in the reproduced quota mismatch | Hosted old-head run 48186906059 failed 12 export browser cases (`lease_lost` during response streaming); request-context diagnosis/fix in progress. Fresh hosted verification, generic quota context-after-wait, full API/OCR/storage coverage and workload remain open | Lead publishes bound-admission fix; QA reviews |
| A release blocker | Hosted 302 run 48185798473: 391 browser tests passed, one financial-save/notification deadlock failed, two pre-existing skips. Older POS/Void deadlock logs belong to expected historical-parent migration093 regression fixtures; that completed fix is preserved | #302 current head `a3a2dcd37a18d949b830be8fdebd247bf651ef4d`; failure retained | Not a runtime verification pass | Additive migration255 `9b00fc67` passed two deterministic real-PG cases and independent review; final hosted/browser/staging still required | Foundation composes reviewed255 with the current stream fix; release lead reruns complete checks |
| OP-03 selective recovery | Actual isolated PostgreSQL/age restore-forward and unrelated-customer invariant probes implemented and writer-verified; independent 14/14 focused cases passed | PR #308 head `c55ce10d98b6f79e93fb29ec0938cab27cbdf2cc`; reviewed sources `e8fa2653` + `eb3be392`, composed tree `96f93c8` | No live/separate-server full-service or RPO/RTO proof | Both review blockers and directory durability corrected; scoped review/composition approved. Hosted/container checks plus live/separate-server/full-service and measured recovery evidence remain required | Recovery implements coherent streaming capacity; release lead completes hosted/staging gates |
| SV-03 complete customer export | Fixed-format async export, complete classified data/history and immutable private versions under implementation; actual archive/checksum tests and availability checks in progress | Migration254 source `948023c1`, independently reviewed; canonical contract composition and publication pending | Ready export artifact now included in recovery snapshot probe; transport/producer capacity mismatch remains open | Actual isolated PG5/5 and HTTP7/7 plus types/lint passed. Remaining: canonical contract composition, lease-only verification/transfer and cancellation, bounded DB snapshot materialization, coherent large-artifact backup profile, lifecycle enforcement and offboarding | Foundation freezes availability truth; Recovery implements bounded streaming profile |

No production deployment, live billing activation, purchase, real customer message
or destructive customer retention has been performed. Paid-web and native
readiness remain unestablished while engineering and operational gates are open.

Updated 2026-12-08. Program owner: BM Lead. Business owner: Abdul-Rahman Ibrahim.
This register distinguishes source implementation, local verification, hosted CI,
staging deployment, operational proof and production acceptance. A checked-in
procedure is not an observed result. No sale-ready or native-ready claim is made.

## Latest verification corrections — December 8, 2026

- Frozen #298 hosted run48166850720 failed one EBT browser assertion (391 passed,
  two skipped; the run is **failed**, not a release gate pass). Its trace showed
  the exact PATCH2345/version2 acknowledgement but the next GET had no response
  while interception was removed. Followup remote`f6ac865a8f73e030cd8648f8381a3b2cf2c27f81`
  preserves the first-card/newer34.56/database2345 checks and now observes exact
  request, refreshed GET and rendered value before removing interception. Scoped
  QA approved; rebuilt focused EBT1 and24 contract exchanges passed. New hosted
  and combined gates remain required. The interception-boundary cause is an
  inference from the trace, not proof of a production browser defect.
- An isolated held-clock test **reproduced** stale Force Clock Out authority:
  suspension committed while the actor waited, yet the old command still stopped
  the clock. Additive252 followup`68ec798aeb8e2e8b3a414b0e58d4eab416340265`
  rechecks locked current actor/session/membership/schedule authority and current
  time after waits. Writer69 real-PG cases pass; final review/browser/hosted gates
  remain open. This is a final-web blocker until verified in the combined candidate.
- Separate draft #301 currently claims migration246 for location licenses, which
  collides with customer onboarding in #297. Both branches are preserved; a PR
  coordination comment identifies the collision before merge/application. No
  license schema is included in this web/operations integration candidate.

## Current engineering checkpoint

This checkpoint supersedes the intake implementation column below; intake facts
remain attributed to their original candidate. PRs remain separate review units.
The repository requires a current-main combined quality result. After #295 moved
main, #296's successful head was behind; its merge was refused rather than
bypassing the rule. The web/operations integration candidate contains current
main and the exact reviewed component commits, with original parent ancestry.
It requires independent composition review and its own full hosted gate before
merge/staging. It is a partial program checkpoint, not a final launch candidate.

| Requirement | Concrete implementation / review | Actual verification | PR / deployment / next action |
|---|---|---|---|
| J / acceptance and evidence | Real-device/study/seven-location/two-close/payroll/two-external-pilot kit, blank observation sheets, draft help and this register | QA reviewed all five files; CSV and diff checks passed; full hosted `48163717997` success | [#295](https://github.com/abdulrahmanmuhamad/business-management/pull/295) merged as `ca7e00be`; no participant result claimed |
| B / OP-01,04 and retention | Runtime login/role graph and FORCE RLS audit, truthful provider/receipt states, newer retained verified recovery-successor prerequisite, current status recovery inventory | Writer full 1,297 units; independent 9 recovery cases and real PG18.6 safe/four-unsafe-state probe with complete rollback; full hosted `48166566502` success | [#296](https://github.com/abdulrahmanmuhamad/business-management/pull/296), head `36ac0844`; QA approved, combined current-main gate pending; no deployed role proof yet |
| B / OP-02,03 engineering | Runnable encrypted online supervisor/SSH receiver/held alerts/failure heartbeat; both evidence and private document originals in same snapshot; file and database deadline cancellation | Independent 43 Node cases and actual PG18.6/age1.2.1 nine-artifact/two-source snapshot/restore probe; Lead actual in-flight query cancellation; lint/range diff checks | [#299](https://github.com/abdulrahmanmuhamad/business-management/pull/299), head `0c47cde9`; QA approved, hosted pending; Spaces, reader OS permissions, actual selective repair, production profile and live operational gates remain open |
| A / dedicated FX-06 core | Operations correction, EBT shift and PNC total/reason real-fixture proof; Close/Escape keep and explicit Cancel discards | Three actual browser cases passed on PG18.6, pinned toolchain/Playwright with local Chromium158; independent scoped source/assertion review | [#298](https://github.com/abdulrahmanmuhamad/business-management/pull/298), head `1f7cae4a`; required pinned hosted check pending; remaining form/lifecycle matrix still open |
| A / dependencies | Only ExcelJS transitive unzipper updated to patched 0.12.4; parent ExcelJS unchanged; two moderate exposure dispositions recorded | Frozen install/policy, lint/types, 1,295 units including real workbook round trips and all workspace builds; independent 45 renderer/export cases; production audit 0 high/critical, 2 moderate | [#300](https://github.com/abdulrahmanmuhamad/business-management/pull/300), head `ba4d0640`; QA approved, hosted pending; no scanner suppression |
| C / SV-01 and E foundation | Separate verified owner intent/acceptance and atomic idempotent unrelated-customer provision; explicit non-destructive lifecycle metadata/history | Eight real PG18.6 cases plus seven focused boundary/rule units; exact seven-path/two-schema contract addition with all prior contracts preserved; independent review | [#297](https://github.com/abdulrahmanmuhamad/business-management/pull/297), corrected head `88a450d0`; original gate failed old whole-contract checksum, strict addition guard fixed and 11 focused cases passed; new hosted gate pending. Owner/operator UI, browser enrollment, enforcement and full export still engineering work |
| G / SV-05 foundation | Additive 247 atomic resource counters/reservations and fenced shared export leases; additive 250 canonical accountant resource scope independent of selected membership | 19 combined onboarding/quota PG cases; 15 accountant/shared-quota PG cases; renew/admit and expired-receipt races tested; independent scoped review | Source `eb80140a` / `b73cda2c`, reviewed but not deployed. Producer/API/UI integration, referenced/historical storage coverage and 100-user/interference measurements remain open |
| A / advance Notes loss | Additive 248/249 carry employee/manager accepted Notes into canonical command intent/hash and immutable first revision, preserving legacy receipt compatibility | Five own-note and four manager-note regressions, 26 combined PG tests; employee note confirmed in actual UI; independent scoped review | Source `06b04461` / `74a828a0`, reviewed but unmerged/undeployed; no invented historical note backfill |
| A / full remaining forms | Hours/Schedule/Pay/shared-form follow-up in progress; browser found approved temporary-coverage Force clock-out mismatch, now Foundation 251 work | Per-form held-save, refusal, remount and payload checks in development; failures remain failures | BM UI/QA + Foundation finish exact matrix and full gate; no FX-06 closure |

Local baseline reference: 151 integration files / 1,485 tests passed; three OCR
configuration failures occurred because that run lacked the required paths. The
configured pinned-runtime OCR file then passed all seven cases. The initial unit
run had two `/run/lock` fixture failures, corrected in #296. These are separate
runs, not a fabricated aggregate pass. Later concurrent local tests hit timeouts;
heavy gates are now serialized. No final whole-program `pnpm check` is claimed.

Still independent engineering, **not owner-only blockers**: complete FX-06 matrix
and final web review; actual enrollment UI/browser; full commercial isolation;
lifecycle enforcement and complete asynchronous data/private-evidence export;
durable signed billing/reconciliation/entitlements and UI; quotas at producers
and measured 100-user capacity; customer tickets/support/retries; portable client
and native authentication/session harness; Spaces transport, actual selective
repair, production target automation and approved publication flows. External
keys/resources, real devices/participants/close cycles/pilots and business/legal
approval remain separate from these unfinished implementation tasks.

## Candidate and observed deployment

| Fact | Exact evidence |
|---|---|
| Fetched main | `45f0a6a1b3a14b73965274089209ab51178b90cc`, includes PR #294; GitHub branch and full local clone agree; no open PRs at intake |
| Baseline hosted gate | [BM quality 48058169603](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48058169603), success on the exact main SHA |
| Latest observed staging deploy | [48064823229](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48064823229), success on the baseline SHA |
| Latest observed staging health | [48065146060](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48065146060), 2026-12-08 07:58 America/New_York: HTTPS, web, worker, PostgreSQL, migration check and unauthenticated smoke passed |
| Fresh recovery inspection | [48162018186](https://github.com/abdulrahmanmuhamad/business-management/actions/runs/48162018186), failed 2026-12-08 16:09 America/New_York: installed root helper rejects `recovery-status`; no recovery facts inferred from failure |
| Local tools | Node 24.21.0, pnpm 12.3.4, PostgreSQL 18.6, independent loopback worktree clusters. Frozen install, `pnpm env:check`, clean migrations 001–245 on application/test DB passed at intake. Final candidate gate remains pending |
| Production | No production deployment or approval performed by this program |

## Requirement register

Rows remain open until their acceptance evidence exists. “Missing” means unblocked
engineering work, not an owner action. Each workstream must replace this initial
assessment with exact commits/PRs and actual test commands/results.

| Requirement | Implementation and tests at intake | Commit / PR | Staging | Operational evidence | Remaining gate | Responsible person / next action |
|---|---|---|---|---|---|---|
| A / FX-06 races | PR #294 has fuel-save and ordered-draft regression specs; retain and rerun them | `45f0a6a1` / #294 | Baseline deployed | Hosted baseline green | Dedicated row coverage and discovered gaps below | BM UI/QA: complete real fixtures/assertions |
| A / FX-06 omitted forms | Inventory explicitly lacks browser proof for EBT, PNC totals, Hours, Operations correction, schedule template/removal and Pay. Review also found unprotected TeamPay forms, unnamed allocation controls, and EBT/PNC Close discarding | Pending | No new deployment | None for new work | Full lifecycle assertions, API/DB effects, sensitive/support exclusion; no applicable row source-review-only | BM UI/QA: fix and execute dedicated browser tests |
| A / final web review | Read-only review found quota, provider-health, retention and deployed-role verification defects; preserve existing policy and financial writers | Pending | Baseline only | Health above is availability evidence | Fix evidenced blockers; final `pnpm check`, diff check, independent review and hosted merged gate | BM Lead + QA |
| B / OP-01 inventory | Existing inventory and recovery-status automation; fresh invocation attempted | Baseline / #287 | Root helper outdated | Run 48162018186 fails before inspection | Current timer/receipt/storage/custody facts unknown | Owner installs reviewed helper; BM Release reruns inspection |
| B / OP-02 online offsite | Snapshot/version/checksum, sealed-set signing and reader modules exist. Supervisor/transport/scheduling incomplete at intake | Pending | Not observed installed | Historical same-host copies only | Completed authenticated offsite cycles, interrupted-copy/freshness/retention proof | BM Release completes automation; owner supplies destination/keys |
| B / OP-03 restore | Existing same-host DB/evidence verification; procedure for separate-host service/tenant recovery | Baseline | Not full-service proof | Historical 74-second same-host verification is not separate-server RTO | Separate-server sign-in/read/write/worker, selective tenant recovery and unchanged others; measured RPO/RTO | BM Release prepares; owner authorizes isolated target/custody |
| B / OP-04 monitoring | Technical health, request traces and problem reports exist. Config-only health and future backup timestamp need correction | Pending | Baseline only | Current web/worker/DB smoke above | Queue/provider/storage/backup measurements and delivered alert evidence | BM Release implements; owner approves one external alert test |
| C / SV-01 onboarding | One-use first-business bootstrap exists; repeatable unrelated-customer provisioning missing | Pending | Not deployed | None | Verified enrollment, atomic receipt/idempotence/retries/rollback, shared identity and no operator finance access | BM Foundation implements without repurposing bootstrap |
| D / SV-02 isolation | Real RLS, pooled connection, evidence, support expiry, drafts/intent suites exist; commercial surfaces need expanded two-customer matrix | Baseline suites | Runtime role safety not freshly proven | No current runtime role audit | Same identity/different roles, identifiers/keys, caches/jobs/exports/recovery/billing and revocation | BM Foundation + QA extend tests and deployed-role audit |
| E / SV-03 lifecycle | Explicit commercial lifecycle, effective/history projection and complete asynchronous customer export missing | Pending | Not deployed | None | State behavior, retained access, export evidence versions/checksums and fresh auth; configurable non-destructive offboarding | BM Foundation implements |
| F / SV-04 billing | No SaaS billing/subscription/entitlement implementation on baseline. Station records remain record-only | Pending | Not deployed | No provider test | Test checkout/portal, raw signature, durable duplicate/reordered events/retries, lifecycle/quantities/plans/invoices and protected internal customer | BM Foundation/Lead implement; owner supplies test-mode provider configuration and approves commercial policy |
| G / SV-05 quotas/capacity | Existing API/export limits are process-local. Export key is user-only. Tracked load wrapper requires absent untracked harness | Pending | Not deployed | No fresh reproducible workload measurement | Atomic customer OCR/storage/export/API budgets; warnings/manual fallback; 100 users/two customers/seven locations and interference/fairness measurements | BM Lead + Foundation implement and measure |
| H / SV-06 operations/support | Existing technical page, attempts, problem feed, scoped grants; customer ticket/history/retry workflow missing | Pending | Not deployed | None end-to-end | Report → diagnosis → approved grant → attributed resolution; idempotent scoped retries and metadata | BM Lead + Foundation implement |
| I / MB-01 portable client | Versioned contracts and server authority exist; presentation-neutral portable client missing | Pending | Not deployed | None | Contract/client compatibility and native harness | BM Lead implements |
| I / MB-02 native sessions | Browser OTP/passkey/12h sessions and strict same-origin checks exist; native/device session exchange missing | Pending | Not deployed | None | Secure storage/deep links/revocation/foreground expiry/step-up plus Safe Drop/evidence/original-command recovery | BM Foundation + Lead; preserve browser CSRF |
| J / FX-12 devices | Automated 320/390/768px coverage exists; real-device scripts to finish | Baseline / #278 | Baseline | No observed real-device acceptance | iPhone Safari, Android Chrome, large text, keyboard, screen reader, home-screen launch | BM Lead prepares kit; owner supplies testers/devices |
| J / FX-13 first use | Existing 5–8-person kit, no results | Baseline docs | N/A | Not observed | ≥90% unassisted core completion, repeat task ≤30s, zero critical scope/data-loss errors with denominators | Owner recruits; BM QA records observed evidence |
| J / FX-14 internal rollout | Seven intended locations preserved; two close cycles/payroll review not observed | Baseline | Staging only | Not observed | Seven real location readiness, close/payroll acceptance and final owner signoff | Owner + managers; engineering provides checklist |
| J / SV-07 external pilots | Two unrelated synthetic provisioning cases and real pilot onboarding still required | Pending | Not deployed | Not observed | Two unrelated customer pilots, billing/support/export/cancellation acceptance | Engineering prepares; owner recruits/authorizes pilots |
| J / integrations | Existing POS/PNC parser and synthetic connector tests; QuickBooks activation not required | Baseline | Existing paths only | No newly supplied authorized live samples | Genuine equipment/report provenance and supported-format verification per customer | Owner supplies permitted samples/access; QA validates |
| J / release/content | Existing manual staging preflight/deploy/health/rollback path; commercial help/legal publication incomplete | Pending | Baseline | No production acceptance | Reviewable production package, exact candidate identity, approved pricing/legal/contact content | BM Lead provides engineering; owner approves content and production |

## Owner actions (external gates only)

Do not send secrets in chat, PRs, logs or artifacts. Engineering defects above must
not be relabeled as owner blockers. Finish all independent engineering first.

| Action | Reason | Account / resource | Secure configuration destination | Exact verification | Blocks |
|---|---|---|---|---|---|
| Install the reviewed release helper once as root | Existing sudo wrapper rejects new read-only command | Existing staging host, root console | `/usr/local/sbin/laila26-release`, root-owned 0755, using `stage-helper` output and verified SHA256 | `sudo install -o root -g root -m 0755 ~/laila26-release.new /usr/local/sbin/laila26-release`; then workflow `recovery-status` with running SHA; retain run URL/output | Fresh OP-01 host facts; new helper commands |
| Confirm existing or authorize isolated offsite destination; install scoped credentials | Host-loss recovery requires independent storage | Approved DigitalOcean Spaces or existing authorized target | Root-owned backup-specific environment/credential file per final recovery runbook; recovery read key separate from publish key | Complete multiple active-writer cycles; retrieve/decrypt/verify every artifact/version; interrupted transfer cannot advance point; measured age ≤900s | OP-02 operational proof, paid launch |
| Supply isolated recovery target and offline identity custody | A local restore does not prove host-loss recovery | Owner-approved separate server, existing included resources first | Recovery host secret store/tmpfs; offline age identity never source signing credential | Full measured sign-in/read/write/worker restore plus one-tenant selective repair; hash other tenants unchanged; compare ≤4h | OP-03, recovery claims |
| Approve recipient and one real test alert | Synthetic alert creation does not prove delivery | Existing transactional mail/monitoring account | Bound verified owner ID/email and root/runtime provider secret store | Trigger authorized technical alert; record provider delivery and recipient receipt; no customer financial payload | OP-04 operational acceptance |
| Supply test-mode billing account configuration | Verify actual provider signatures/reconciliation without charging | Owner's separate SaaS billing account | Final test billing secret variables in staging secret store and provider webhook settings; never application source | Test checkout, signed webhook replay/reordering, invoice failure/recovery/cancel and portal; zero live charges | SV-04 provider verification |
| Approve plans/allowances/trial/grace/retention and pilot invoicing rules | Engineering cannot invent binding commercial or destructive retention policy | Business owner | Reviewed plan configuration and approved policy documents | Owner reviews rendered plan/limits and state matrix; synthetic prices replaced only after approval | Commercial publication/live activation |
| Approve privacy/terms, support address and commercial disclosures | Business/legal commitments require owner review | Business/legal owner, domain/contact accounts | Approved publication content and configured business contact destination | Verify exact final pages/versions/links, consent/notice flows and actual support route | Paid public launch |
| Provide permitted genuine POS/PNC samples/access | Synthetic formats do not prove live equipment compatibility | Station/provider account and original samples | Private authorized evidence intake/test fixture vault, never public repository | Record equipment/model/format/timezone/source mapping; parse exact totals and reconcile; owner accepts scope | Customer-specific integration claims |
| Recruit device/study/internal/pilot participants | No participant/device/live close outcomes can be fabricated | 5–8 unfamiliar testers, seven locations, two unrelated pilot customers | Anonymized acceptance evidence packet; private customer data stays private | Execute acceptance kit; record denominators, two close cycles, payroll and pilot billing/support/export/cancel results | FX-12/13/14, SV-07 |
| Approve exact production candidate after all gates | Production deployment remains explicitly owner-controlled | Production hosting/domain and owner | Approved immutable release record/configuration | Review final green merged CI + staging acceptance, backup/restore and rollback; sign candidate SHA and deployment window | Production release only |

## Final approval checklist

- [ ] Exact merged candidate SHA and image/configuration identities recorded.
- [ ] Required review, hosted PR/head and merged CI green; full pinned local
  `pnpm check` and `git diff --check` recorded, no blocked check counted as pass.
- [ ] FX-06 every reachable applicable form has behavioral browser proof.
- [ ] Staging deployed that exact candidate; authenticated read/write/recovery,
  worker and runtime-role audit pass.
- [ ] Recovery inventory current; independent recoverable backup and measured
  full-service/selective recovery meet the approved gates.
- [ ] Two-customer provisioning/isolation/lifecycle/export/billing/quota/support
  acceptance verified; internal tenants unchanged and exempt by approved policy.
- [ ] Native client/session harness passes without weakening browser protection.
- [ ] Device, study, seven-location/two-cycle/payroll and external pilot evidence
  observed and accepted; genuine integration claims limited to proven formats.
- [ ] Approved pricing/limits/legal/help/contact content and operational staffing.
- [ ] Production preflight/smoke/rollback reviewed and owner approves this exact
  candidate. Live billing activation is a separate explicit approval.

Current conclusion: **no production release candidate has passed every required
gate; paid-web launch and native conversion readiness are not established.**

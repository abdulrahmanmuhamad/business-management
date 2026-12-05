# UX remediation: implementation evidence manifest (FX-00)

Program: the immediate fix program from `Business-Management-Engineering-Fix-Plan-2026-12-05` (FX-00 to FX-14, OP-01 to OP-04).
The SV and MB items are later milestones and are out of scope here. Nothing in this directory claims a release, a real-device
result, an observed usability result or an off-host restore unless the evidence line says so.

Status vocabulary (plan section 11): Planned, Ready, In progress, In review, Verified, Released, Blocked.
"In review" means a PR is open and its hosted CI result is recorded; "Verified" needs hosted CI plus the item's acceptance evidence.

## 1. Baseline (recorded 2026-12-05 01:16–01:40 America/New_York)

| Fact | Value | How it was established |
|---|---|---|
| Audit/plan baseline | `3f8047655398ea326763ce113c41966355074504` (merge of PR #262) | Plan section 1 |
| Current `main` at start of work | `3f8047655398ea326763ce113c41966355074504` | `git clone` + `git log -1`; **identical to the audit baseline**, so no later fix exists to credit |
| Migration head | `233_sales_history_first_date.sql` (233 files) | `ls packages/database/migrations` |
| Pins | Node 24.21.0, pnpm 12.3.4, PostgreSQL 18.6-bookworm (digest `1c59e2c3…`), Playwright 1.63.0, Next 16.4.6, React 19.3.0 | `package.json`, `.node-version`, `compose.yaml` |
| Hosted CI on baseline | **BM quality run 47266507017: success** (push to main, 2026-12-04T04:25Z) | `gh api …/actions/runs?head_sha=3f80476…` |
| Deployed (staging, used by the stations) | `3f80476…`, deployed 2026-12-04 (runs 47281157915 deploy, 47281435341 health: success) | Project doc `STAGING-DEPLOY-RECORD-2026-12-04-PR-262-BLOCKED.md`, run logs |
| Open partner work | PR #263 `ops/staging-prune-step` (touches staging helper/workflow) | `gh api …/pulls?state=open`; **not modified by this program** |
| Provider configuration | Off-host backup provider: none (Spaces approved 27 Nov, needs DigitalOcean access). Email/push delivery: not inspected from here. QuickBooks: not part of this program. | Runbook `staging-deployment.md` §Backup; see OP-01 |

### Supported roles and shells
primary_owner, partner (owner-like delegate), manager (per-location grants), employee (live access in shift windows; personal pages always),
guest, accountant (separate `/accountant` shell), platform support (grant-scoped, `/platform` technical page), unassigned welcome state.

### Existing required checks
`.github/workflows/quality.yml` → job `quality` runs `pnpm check` (env:check, lint, typecheck, contracts:check, unit, integration on PostgreSQL 18.6,
build, full Playwright E2E) and rejects generated-file drift; `quality-gate` ("BM required quality gate") passes only when `quality` succeeds.

## 2. Local environment actually used (deviations recorded, not concealed)

The pinned toolchain could not be reproduced in this session:

- Docker Engine is present but cannot pull images (`registry-1.docker.io` is not reachable from the agent proxy), so the pinned
  `postgres:18.6-bookworm` image is unavailable. An npm-packaged PostgreSQL 18.6 build was downloaded but executing a downloaded binary was
  refused by this session's safety policy, so it was not used.
- `nodejs.org` is not reachable; the session's Node is **22.23.5**, not 24.21.0. `pnpm env:check` therefore fails by design in this session.
- Local database: the machine's **PostgreSQL 16** (`/usr/lib/postgresql/16`), cluster on `127.0.0.1:55432`, roles/databases from
  `infra/postgres/init/001_local_roles.sql`. All 233 migrations apply and replay on it.
- Browser: system Google Chrome (Playwright `channel: "chrome"`, the repository's non-CI default).

Consequences: local runs are **focused development evidence only**. The authoritative gate for every candidate is the hosted `BM quality`
workflow on the PR head/merge SHA, which uses the exact pins. Local results that differ because of PostgreSQL 16 are listed below and are
not counted as regressions or as passes.

### Baseline local results at `3f80476` (Node 22.23.5, PostgreSQL 16)

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | pass |
| `pnpm lint` | pass |
| `pnpm typecheck` | pass |
| `pnpm contracts:check` | pass |
| `pnpm test:unit` (shallow clone) | 15 failures, all historical-blob comparisons that need full Git history |
| `pnpm test:unit` (after `git fetch --unshallow`) | **pass: 117 files, 1,220 tests** |
| `pnpm test:integration` | see `baseline-integration.md` (environment-related failures on PostgreSQL 16; hosted CI on PostgreSQL 18.6 is green at this SHA) |
| `pnpm env:check` | fails: Node 22.23.5 ≠ 24.21.0 (environment) |

## 3. Finding status at baseline (all ten UX findings plus applicable operational findings)

Each row was rechecked against current main source; "reproduced" names the concrete code path. Browser reproduction of the same
behavior is part of each item's regression test (written to fail on the baseline behavior).

| Finding | Current status at `3f80476` | Evidence (source path) | Existing related fix to credit | Work item |
|---|---|---|---|---|
| UX-01 stale/misleading pay | **Reproduced.** `MyPay` reads `/api/v1/me/pay-periods` once in `useEffect([])`; heading reads "{location} · paid {period_end}"; "Paid $0.00" shown under it | `apps/web/app/pay/my-pay.tsx` | Shared refresh signal (UXN-03) exists but My pay does not use it; `employee-home.tsx` already uses `useAuthorizedRead` with `refreshOnSave` | FX-01 |
| UX-02 lost drafts/uncertain retries | **Reproduced (lifecycle gap).** Module/day tabs remount the form via `key={location:module:date}`; no leave guard, no draft store; `apiSend` keeps an uncertain key only in memory (`uncertainCommands` Map), lost on reload | `operations/daily-workspace.tsx`, `module-client-utils.ts` | In-memory same-payload key reuse in `apiSend`; cash body `request_id` + saved receipts (migration 215) | FX-06, FX-07 |
| UX-03 misleading Configured badge | **Reproduced.** Badge is `'Configured'` for every non-restaurant location regardless of PNC/source/staffing state | `administration/owner-locations.tsx:27` | — | FX-08, FX-09 |
| UX-04 implicit first location | **Reproduced.** Administration uses `locations[0]` for owners on All locations; cash falls back to `locations[0]` | `administration/page.tsx:19`, `cash/page.tsx:10` | — | FX-03 |
| UX-05 UUID business labels | **Reproduced.** Business switcher option text is `{tenantId} · {role}` | `app-shell-interactions.tsx:235` | — | FX-04 |
| UX-06 fragmented navigation/setup | Present: setup spread over Administration, Settings, Settings/Fuel, location cards | `lib/ui-shell.ts`, `administration/*`, `settings/*` | `PageReturn` exists | FX-09, FX-10 |
| UX-07 unhelpful errors | **Reproduced.** Error bodies carry `request_id: randomUUID()` minted at response time and never logged; no ingress request context; `ApiRequestError` has only message/status | `lib/*-routes.ts` error helpers, `module-client-utils.ts` | Safe server messages already avoid SQL/stack text | FX-02, OP-04 |
| UX-08 links to denied manager features | **Reproduced.** Cash/Transfers menu items shown to any non-employee with generic `operations view`, not `bm.cash_level`/manager-off | `lib/shell-capabilities.ts:24` | Endpoint checks deny correctly (dead end, not a leak) | FX-05 |
| UX-09 completion terminology | Present (source review): POS receipt, PNC match and month provisional states use separate projections but generic wording | `my-work.tsx`, `reports/months-client.tsx`, POS/PNC views | Migrations 213/218/230 already separate PNC freshness and period labels | FX-11 |
| UX-10 unproven first use/device | Open: no observed participant study or real-device evidence exists | — | Existing 390 px no-side-scroll checks in several E2E specs | FX-12, FX-13, FX-14 |
| SA-03 isolation (applicable part) | Partly addressed by existing RLS/foundation suites; new surfaces in FX-03–FX-05 must add negative cases | `tests/integration/*isolation*`, support-grant suites | Existing FORCE RLS tests | FX-03, FX-04, FX-05 |
| SA-04 support operations (applicable part) | Technical page shows static app/DB status only | `platform/platform-client.tsx` | Worker readiness reports unresolved jobs (migration 229) | OP-04 |
| SA-05 recovery gap | **Open.** Daily quiesced backup set verified locally; no off-host copy; no separate-host drill; RPO/RTO targets not met | Runbook §Backup (28 Nov measurements); run 47276876447 log (set `20261204T055111Z-3f8047655398` verified) | Coordinated encrypted backup + local restore drill exist | OP-01, OP-02, OP-03 |

## 4. Initial failing regression cases (expected behavioral change)

| Case | Fails on baseline because | Item |
|---|---|---|
| `tests/unit/my-pay-wording.test.ts` | `paydayText`/`paidSoFar` do not exist; headings say "paid" | FX-01 |
| `tests/e2e/pay-redesign.spec.ts` (extended) | Already-open My pay never shows the new payment on return; no stale label/Retry; 403 does not clear | FX-01 |
| Further cases are added per item and listed in `traceability.md` | | |

## 5. Files in this directory

- `README.md`: this manifest (baseline, environment, finding status).
- `inventory.md`: route/form inventory (state ownership, persistence, navigation, canonical writer, receipt path, permission checks, tests).
- `traceability.md`: finding → task → commit/PR → tests → acceptance evidence → status/blocker (kept current through FX-14).
- `decisions.md`: material design decisions and reasons.
- `baseline-integration.md`: baseline integration-suite results in this session's environment.

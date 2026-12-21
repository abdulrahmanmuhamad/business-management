# Security review 20 Dec 2026: low-risk findings (L1–L9)

Source: the security and performance review of commit 3d04b7a. This branch closes the nine low-risk findings. High and
medium findings are separate work.

| ID | Finding | Outcome | Where |
| --- | --- | --- | --- |
| L1 | Page policy allowed `script-src 'unsafe-inline'` | Fixed. App pages get a per-request nonce (`apps/web/proxy.ts`, `lib/content-security-policy.ts`); the root layout puts it on the theme script; Next.js adds it to its own scripts. Caddy's policy becomes a default (`?Content-Security-Policy`) for responses that set none, so pages keep the strict policy and downloads keep their own sandbox policy, which Caddy used to overwrite. | `apps/web/proxy.ts`, `apps/web/app/layout.tsx`, `infra/staging/Caddyfile`, `Caddyfile.qa` |
| L2 | Session tokens readable in the database; 12-hour sessions | Partly fixed: expired sessions are now deleted (L3), so a database copy holds only sessions from the last 7 days. Backups are already encrypted. Owner decision open: do staff share a phone or PC at the stores? If yes, add a shorter idle sign-out for those devices. | — |
| L3 | Expired auth rows never cleaned; unindexed `notification_subscriptions.session_id` | Fixed. Migration 277: index, and `bm.auth_housekeeping()` run by the worker hourly (sessions expired > 7 days, verifications expired > 1 day, rate-limit rows idle > 1 day; 500 per batch). A push subscription on a removed session is detached exactly as at sign-out (migration 081). | `packages/database/migrations/277_…`, `packages/database/src/auth-housekeeping.ts`, `apps/worker/src/runtime.ts` |
| L4 | Business rate limits in memory | Accepted for one web container; documented in `apps/web/lib/business-rate-limit.ts`. Move to `bm_auth.rate_limits` before running a second container. | code comment |
| L5 | 9 dependency advisories | Fixed: overrides for `cross-spawn` 7.1.2, `minimatch` 11.0.20, `semver` 6.3.2/7.8.6, ExcelJS's `unzipper` 0.12.5 and `uuid` 11.1.1. `glob` GHSA-c6wh-w8c3-cv3g accepted in `auditConfig.ignoreGhsas`: only archiver-utils inside ExcelJS's zip writer uses glob 7, and the app never calls that API. `pnpm audit`: 0 open (1 ignored). | `pnpm-workspace.yaml`, `pnpm-lock.yaml` |
| L6 | Trusted proxy range 172.16.0.0/12 | No change needed, reclassified. Better Auth uses the list only to skip proxy entries inside `X-Forwarded-For`; it never checks who connected. Caddy overwrites that header with the connecting address, and only project containers share a network with `web:3000`. Rule recorded in `apps/web/lib/auth-environment.ts`: never attach web to a network shared with outside containers. | code comment |
| L7 | Realistic auth secret committed in a test | Fixed: the test now generates it per run. Owner check: confirm the live `BETTER_AUTH_SECRET` is not `Zf9qP2yN7…`; if it is, rotate it (everyone signs in again once). | `tests/unit/staging-deployment.test.ts` |
| L8 | Tank-gauge stations share one tunnel network | Fixed in the runbook: `PostUp`/`PreDown` rule that drops station-to-station forwarding, and the two commands that verify it. Routers already accept gauge traffic only from 10.88.0.1. Owner check on the server once tunnels are in use. | `docs/runbooks/tank-gauge.md` |
| L9 | `bm.cash_session` lacked the runtime-role guard | Fixed in migration 277: same guard as `bm.resolve_schedule_session`; only `SET LOCAL ROLE bm_app` callers resolve a cash session. | migration 277 |

## Deploy notes

- Migration 277 is additive (one index, one function, one grant, one function body). Rollback of the code alone is
  safe: the old worker never calls the new function, and the cash guard only refuses non-web callers.
- After deploy: sign in, open a page and check the browser console shows no Content-Security-Policy errors (Home,
  Documents with a PDF, Notifications sign-up for push). The response for a page must carry a `nonce-` policy.
- Pages now always render per request (the nonce needs it). Seven small pages that were prerendered become per-request:
  `/sign-in`, `/enroll`, `/legal/privacy`, `/legal/terms`, `/platform`, `/quickbooks/disconnected` and the not-found page.

## Checks run (20 Dec 2026, local Postgres 16, Node 22)

| Check | Result |
| --- | --- |
| `pnpm typecheck` | pass |
| `pnpm lint` | pass |
| `pnpm test:unit` | 1,548 passed (after fetching enough git history for the history-based tests) |
| `pnpm test:integration` | Same 39 failing files as unchanged `main` on this machine (Postgres 16 instead of 18, no OCR Python, permission fixtures); no new failure. New `auth-housekeeping` tests pass (5). `evidence-queue` worker-function list updated for `auth_housekeeping`. |
| `pnpm audit` | 0 open, 1 ignored (glob, reasoned above) |
| `next build` | pass; proxy registered |
| Browser, built app | Every page script carries the per-request nonce (14 of 14 on `/sign-in`); no CSP errors on `/sign-in`, `/enroll`, `/legal/privacy`, `/`; Next.js client starts. |
| E2E subsets (`CI=1`) | authentication, fe01-shell, documents, installable-app: 11 passed. cash-reconciliation, landing-dashboard, fe02-employee, fe04-owner, in-page-camera, fe03-manager: same failures as `main` on this machine, plus one timeout that passed 6/6 on rerun. |

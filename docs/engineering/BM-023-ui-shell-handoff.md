# BM-023 UI shell engineering handoff

Date: 2026-09-19

Ticket: `BM-023 — UI Navigation / Welcome / Location Switcher`

Branch: `codex/bm023-ui-shell`

Approved base: `1c2b0036ed465cd92d8966cc81946c4d8048c181`

Implementation/test tip before this evidence record:
`ffc56b5` (`test(ui): cover BM-023 navigation and responsive access`). The
exact final SHA that contains this record is supplied in the final task report;
a commit cannot contain its own hash.

## Outcome and ticket boundary

BM-023 replaces the authenticated engineering-style home with a responsive,
client-visible Business Management shell. It implements the authenticated welcome
route `/`, desktop sidebar, sticky top bar, phone drawer, authorized location
selection, All Managed Locations context, role labels, active support indicator,
location cards, and clear access to `/account/security`.

The ticket covers P1-01, P1-03, P1-06, P1-19, P1-21 and AT-02, AT-03, AT-06,
AT-31 at the shell/navigation boundary. It does not implement an operational
dashboard, schedule editor, financial report, Safe Drop UI, payroll UI, BM-024A,
or any later business workflow. Unavailable areas are non-links labeled
`Available in a later milestone`; they do not masquerade as active modules.

No fake sales, revenue, profit, cash, employee, payroll, Safe Drop, PNC, alert,
completion, or performance values are rendered. The welcome page shows only the
current authenticated identity, human-readable role, server-authorized locations,
selected navigation context, support mode when active, and account-security access.

## Server authority and location-selection strategy

`authenticatedContext()` remains the authority for authentication, pending state,
tenant membership, role, ordinary authorized locations, and support state.
Unauthenticated `/` requests still redirect to `/sign-in`; pending or unassigned
requests still redirect to `/pending`.

Ordinary shell locations are projected only from `current.policy.locations`.
For an active support grant, location IDs come only from the server-resolved
`current.policy.support.locations`, and their labels are loaded through the existing
scoped `readAuthorizedLocationAbout` database capability. A missing field grant,
revocation, expiry, wrong location, or failed current authorization omits the label;
there is no raw shell SQL or client-provided location list.

The selected context is inspectable URL state: `?location=<authorized UUID>` or
`?location=all`. `resolveLocationSelection` compares the request only against the
fresh server-authorized projection on every render. An unknown, foreign, duplicate,
stale, revoked, or ineligible `all` value redirects to the deterministic safe
fallback without querying or revealing the requested location. One authorized
location selects naturally. Multiple owner, partner, or manager locations default
to All Managed Locations. Employees never receive an all-location union.

All Managed Locations is navigation context only. The shell renders safe
per-location cards and no aggregates. It creates no membership, grant, live/work
access, payroll union, operational authorization, or Safe Drop authorization.
Every real route continues to enforce its own current server policy. Browser
coverage proves refresh and back/forward behavior and proves that a revoked
assignment disappears on the next server request.

## Role and support presentation

Approved internal role values map to the following human labels:

- `primary_owner` → `Primary Owner`;
- `partner` → `Partner`;
- `manager` → `Manager`;
- `employee` → `Employee`;
- active support context → `Platform Administrator` plus a support-access badge.

Employees receive Home, My work, My schedule, and Documents placeholders only;
they do not see management, reports, workforce, or administration navigation.
Management roles receive the scalable later-module structure, but Home and Account
Security are the only active destinations in BM-023. Support navigation is reduced
to scoped placeholders. No navigation item is used as authorization.

Active support renders a visible status banner with `READ ONLY` or `FULL`, states
that actions remain attributed to the administrator identity, and explicitly avoids
impersonation language. The support browser test proves only the approved location
label is visible and that owner revocation makes the next navigation lose all
business context and redirect to sign-in under the existing selected-session policy.

## Reusable UI, responsive behavior, and accessibility

`packages/ui/src/index.tsx` now provides strictly typed presentational primitives:
`AppShell`, `Sidebar`, `TopBar`, `NavigationItem`, `RoleBadge`, `AccessBadge`,
`WelcomePanel`, and `SectionCard`. These components contain no session, database,
tenant, grant, or permission decisions. Application policy and support label
resolution remain under `apps/web`.

The desktop render uses a dark sidebar, sticky top bar, light content surface, and
responsive content grid. At phone width the desktop sidebar is removed and a real
drawer is initially closed. The menu trigger exposes an accessible name,
`aria-expanded`, and `aria-controls`; the panel can be closed by its button,
backdrop, navigation, or Escape, and Escape returns focus to the trigger. A visual
review found that mobile `backdrop-filter` initially clipped the fixed drawer to
the top-bar containing block; the phone breakpoint now disables that effect, and
the recaptured drawer fills the viewport correctly.

The location selector is a native labeled `select` in a named form with an explicit
Apply button. Only server-projected options are serialized. Focus uses a visible
three-pixel outline, interactive targets meet the phone layout, navigation uses
semantic `nav` landmarks and `aria-current`, support/empty states expose status
semantics, and a skip link targets the shell main content. The phone browser test
proves menu keyboard activation, Escape close/focus return, account-security
navigation, keyboard location application, readable content, and no horizontal
overflow at 390×844. Captured ignored test artifacts were manually inspected at
1366×820 and 390×844, including the open drawer.

## Privacy and security review

- Tenant/location IDs from the URL are never authority and are never sent to a
  business API by the shell.
- Unknown and cross-tenant location requests are canonicalized without exposing
  names, counts, roles, or existence.
- Revoked location state is not retained in client storage; the next server render
  re-resolves policy.
- Roles come only from server policy, never email, URL, or client state.
- Support names require the active scoped grant and an existing authorized read
  capability; expiry/revocation fails closed.
- No payroll/private values, hidden counts, aggregate totals, permission grants,
  policy internals, session tokens, secrets, command data, or evidence metadata are
  requested or serialized to the browser.
- User/location text is rendered through React text nodes; no HTML injection surface
  or untrusted URL target is introduced.
- Shell context does not bypass BM-010 live/work windows or BM-012 API checks.

## Contract, migration, dependency, and API identity

There is no OpenAPI, generated schema, example, event, public API route, database
schema, RLS/ACL, or migration change. `packages/contracts/**` and migrations
001–033 are byte-identical to the approved base under Git; migration 034 is absent.
No package manifest or `pnpm-lock.yaml` changed, and no UI/icon dependency was added.
The frozen install used the existing pnpm 12.3.4 lockfile and supply-chain policy.

No configuration change is required for the product. The ignored local `.env`,
native PostgreSQL 18.6 data directory, build output, screenshots, traces, and test
reports are developer-only evidence and are not tracked.

## Validation evidence

Developer validation used Node 24.21.0, pnpm 12.3.4, and an isolated PostgreSQL
18.6 native cluster on loopback port 55623.

| Command / evidence | Result |
|---|---|
| `node --version` | PASS: `v24.21.0` |
| `corepack pnpm --version` | PASS: `12.3.4` |
| `corepack pnpm install --frozen-lockfile` | PASS: lockfile current; 456 packages reused from the content-addressable store |
| `corepack pnpm env:check` | PASS after isolated ignored local configuration |
| `corepack pnpm lint` | PASS, zero warnings |
| `corepack pnpm typecheck` | PASS for all workspaces |
| `corepack pnpm contracts:check` | PASS: OpenAPI 3.1, JSON Schema 2020-12, 17 event bindings, 83 examples |
| `corepack pnpm test:unit` | PASS: 22 files / 309 tests, including 9 BM-023 helper cases |
| `corepack pnpm test:integration` | PASS: 19 files / 414 PostgreSQL tests; migrations 001–033 unchanged on replay |
| `corepack pnpm build` | PASS: optimized Next build and workspace builds |
| `corepack pnpm test:e2e -- tests/e2e/navigation.spec.ts` | PASS: 6/6 focused BM-023 browser scenarios |
| `corepack pnpm test:e2e` | PASS: 22/22 browser tests, including BM-007/009/010/011/012 regressions |
| visual review | PASS after fixing the observed clipped phone drawer; desktop, closed phone, and open phone drawer inspected |

The focused BM-023 browser scenarios cover unauthenticated/pending routing; owner
multi-location selection, foreign-ID privacy, refresh and history; manager
per-location context without payroll aggregation; reduced employee navigation and
revocation; phone navigation/location/overflow/keyboard/security; and support mode
plus revocation. The aggregate browser suite includes the existing passkey, session,
access-window, scheduling, support-grant, Safe Drop, evidence, health, and outage
journeys. The aggregate integration suite includes all existing BM-007 through
BM-012 database/application regressions.

Initial failures are retained rather than relabeled:

- the first parallel static attempt found incomplete package links and sandboxed
  registry denial before reaching source diagnostics; the frozen install restored
  the exact lockfile and passed;
- the first build compiled but environment-guarded page collection rejected a
  missing `BM_ENV`; documented ignored local configuration fixed it;
- the first infrastructure attempt had no discoverable PostgreSQL binary; the
  documented existing 18.6 binary path was configured;
- the first native start found port 55432 occupied; the isolated cluster moved to
  55623 and initialized successfully;
- the first focused browser run passed 1/6 because four locators fuzzily matched
  both the selector and its named form, while one direct support fixture violated
  canonical array ordering; exact locators and the canonical synthetic projection
  fixed those harness errors;
- the next focused run passed 5/6 and found one duplicated hidden/desktop text
  locator; the semantic desktop scope was made exact;
- manual screenshot review then found the real mobile drawer clipping described
  above; the responsive CSS was fixed and all six focused plus all 22 aggregate
  browser tests passed.

## Rollback, risks, and next dependency-ready task

Rollback is application-only: revert the BM-023 feature and test commits while
retaining every database migration, API, audit, schedule, support, evidence, and
Safe Drop record. No data backfill, schema reversal, cache migration, configuration
change, or external coordination is needed.

Known intentional limitation: later module destinations remain unavailable until
their owning tickets deliver approved real pages and APIs. Location selection is
not a persistent preference store; it is explicit URL navigation state and is
revalidated on every shell render. Support location labels are omitted when the
active support field scope cannot authorize the existing About projection.

BM-024A is dependency-ready from the BM-023 UI-shell perspective after independent
exact-SHA BM-023 QA and Lead approval. BM-024A was not started. Nothing was pushed,
no PR was opened, nothing was merged, and nothing was deployed.

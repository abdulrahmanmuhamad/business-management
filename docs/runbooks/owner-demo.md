# Owner Demo presentation runbook

This runbook presents only capabilities completed through BM-013. All names, emails, amounts, and files are fictional. The demo uses a worktree-owned PostgreSQL data directory and database named `bm_owner_demo`, worktree-derived loopback ports, captured email OTPs, and `.local/owner-demo` storage. The commands print the exact URLs chosen for this checkout.

## 1. Prerequisite check

From the repository root, confirm Node.js 24.21.0, pnpm 12.3.4, and the documented PostgreSQL 18.6 native binaries are installed. No internet or production account is required after dependencies and browser assets are installed. Do not set production, staging, or CI variables.

## 2. Reset the demo

In PowerShell, opt into the destructive demo boundary explicitly, then reset:

```powershell
$env:BM_DEMO_MODE = 'true'
corepack pnpm demo:reset
```

The command validates the caller environment before applying defaults. Empty, alternate-case, CI, staging, production, conflicting URL, port, manifest, or storage values fail closed. It owns `.local/owner-demo/infrastructure/postgres-data`, retains `.local/owner-demo/infrastructure/ownership.json` across resets, and replaces only the exact demo database and `.local/owner-demo/state`. A rollback copy is retained until migration, seed, account-sheet generation, and verification all succeed. The first reset records a canonical fixture; later resets restore that fixture so business, audit, and outbox identifiers remain stable. Obsolete cached fixture generations are rebuilt inside the same rollback boundary. The verifier requires the reviewed canonical identity digest `9b026c9f9167c00f119ad2eae741abf52018e8e42702e209923eb9d6516afa00` and effect digest `26e0718d613403ee9751bda0c409af30f3869206362f30d757c384ede0d3adf1`.

The only runtime fixture manifest is `.local/owner-demo/state/demo-manifest.json`. Reset, seed, verification, and the web runtime use that exact owned path. A missing, malformed, stale, symlink-escaped, or outside-root manifest fails closed with a bounded **Demo data unavailable** message; stop, reset, and start the demo to recover.

## 3. Start the demo

With `BM_DEMO_MODE` still exactly `true`, run `corepack pnpm demo:start` and leave the terminal open. The command refuses occupied ports, starts the web app and worker on the printed worktree-derived loopback URLs, and accepts readiness only when both services return the new launch generation. Use the exact printed `http://localhost:...` URL for sign-in and OTP redirects. Press Ctrl+C to stop that launch's web/worker processes. Run `corepack pnpm demo:stop` to stop any recorded launch and the exact worktree-owned PostgreSQL process. PID, process start, executable, command, data directory, port, and ownership-token checks prevent stopping a reused or unrelated process. Stale process markers are cleaned only after confirming they do not identify a running owned process. `demo:stop` is safe to repeat when PostgreSQL is already stopped. Database data and ownership metadata remain available for restart.

## 4. Verify readiness

Open the web and worker readiness URLs printed by `demo:start`. Each must report ready before presenting. If either does not, stop the start command, run the reset once, and start again. Never substitute an already-running service on those ports.

## 5. Open the account sheet

Open `.local/owner-demo/state/OWNER_DEMO_ACCOUNTS.md`, or use **Demo accounts** on the sign-in page. The sheet lists only fictional emails, roles, expected landing pages, scope, and suggested demonstrations. It never contains a password, OTP, cookie, session token, or passkey.

## 6. Sign in as the owner

At the printed sign-in URL, enter `owner@harbor-demo.invalid` and request a code. Open **Demo OTP inbox**, confirm the newest entry says **Ready**, enter its six-digit code, and sign in. Refresh the inbox to show that the code is now **Used**; a second submission must fail. Codes expire after five minutes.

## 7. Show tenant and location context

On **Home**, point out Harbor Lantern Retail LLC, the Primary Owner role, and the workflow shortcuts. Use the location switcher to move between Maple Harbor Fuel and Lantern Market. The shell changes only within the signed-in tenant; Juniper Kitchen is not disclosed.

## 8. Show people, assignments, and grants

Open **Administration**. Review the protected primary owner, partner, manager, and employee. The primary owner has no suspend or mutation control. Show Marcus Reed's Maple Harbor Fuel assignment and the bounded Operations, Schedule, and Payroll grants. Optionally add the pending demo user, create an assignment, or delegate/revoke a supported permission; every visible control calls an existing public route and reports success or a safe error.

## 9. Show schedule and coverage

Open **Schedule** at Maple Harbor Fuel. Review Elena Park's current published shift and the explicit “not proof of presence” label. Review current and revoked temporary coverage states. Optionally create a future coverage window, revoke current coverage, or use **Create template and publish next week**. These actions are server-authorized and may intentionally return a conflict when dates overlap without approval.

## 10. Show Safe Drops

Open **Operations**. The authoritative server total is **$2,350.00**: PNC **$1,650.00**, Reg **$500.00**, and Liquid **$200.00**. Page through records if offered. Create a new exact-cent Safe Drop to demonstrate validation and the 201 workflow. There are no correction, cancellation, totals-report, or export controls.

## 11. Show vendors

Review the permanent vendors and use **Next 5 vendors** to prove cursor paging. The seeded list includes single-location bindings and Atlantic Paper Co. bound to both Harbor locations. Create a location-bounded vendor and note the 201 success. There is no vendor update or lifecycle control because no such public route exists.

## 12. Show a vendor payout with Evidence

In **Payouts**, select **Vendor**, choose a permanent vendor, enter exact cents and an invoice number, and select **Attach verified fictional invoice evidence**. Submit it. The file is a local fictional object under the isolated demo root; the UI exposes no storage path or provider detail. Existing Evidence APIs remain responsible for authorization and download.

## 13. Show Payroll and Owner Expense

Create a Payroll payout for Elena and an Owner Expense payout. Review the seeded Payroll rows. The server returns full, creator-amount, or restricted shapes based on the viewer; the browser does not fetch hidden fields or reconstruct private values.

## 14. Show Cash and Check validation

Switch the payout method between Cash and Check. Check reveals its conditional check-number field. Submit a blank amount or malformed cents value to show client validation, then submit a valid exact integer-cent value. Errors for validation, conflict, forbidden access, unavailable dependencies, rate limiting, or outage are presented without internal policy details.

## 15. Compare partner and manager

Log out from **Account → Security**. Sign in through a new OTP as `partner@harbor-demo.invalid`, then as `manager@harbor-demo.invalid`. The partner has delegated authority but cannot mutate the protected primary owner. The manager is restricted to Maple Harbor Fuel and sees only their authorized navigation and actions.

## 16. Show employee live access and Payroll privacy

Sign in as `employee@harbor-demo.invalid`. **My schedule** shows the current published assignment; Operations access is backed by actual current work coverage, not a grace-only claim. Lantern Market remains denied. In Payouts, the employee-created Payroll record shows the creator amount while other Payroll details use the exact restricted projection.

## 17. Compare platform support states

Sign in in sequence as `admin-none@platform-demo.invalid`, `admin-read@platform-demo.invalid`, and `admin-full@platform-demo.invalid`. No-grant support stays pending and can request bounded access. READ ONLY shows the support banner, Maple Harbor Fuel scope, expiry, and no mutation controls. FULL shows the same attribution and bounded scope with permitted controls. This is support attribution, never impersonation. Return as the owner to review or revoke access in **Administration**. The existing approval/extension route requires an independent passkey-authenticated owner session, so an email-OTP session truthfully shows that security requirement instead of offering a control that would fail; enroll and use a local passkey from **Account security** before demonstrating approval or extension.

## 18. Prove cross-tenant nondisclosure

Sign in as `owner@juniper-demo.invalid`. Only Juniper Table Group LLC and Juniper Kitchen appear. Harbor tenant names, locations, people, counts, and records are absent. Conversely, Harbor identities never receive Juniper data. Treat a generic forbidden/not-found response as the expected result of any copied cross-tenant URL probe.

## 19. Logout and switch accounts

Use **Account → Security → Sign out** between identities. Request a fresh OTP for every login. Never reuse a browser session to imply another role and never copy an OTP into notes or slides.

## 20. Recover or reset

For presentation mistakes, changed data, or the bounded **Demo data unavailable** state, stop the running app, run `corepack pnpm demo:reset`, then `corepack pnpm demo:start`. Reset is intentionally repeatable and restores the reviewed canonical database and private fixture files without changing canonical business, audit, or outbox identifiers. It never deletes outside the exact demo database and `.local/owner-demo/state`; infrastructure ownership metadata survives.

## Governed automated demo test mode

`corepack pnpm test:demo:e2e` is the only supported automated path. Its wrapper supplies an exact internal token, uses only loopback `*_test` credentials and `.local/owner-demo-test`, verifies the fresh seed and database clone against the reviewed identity digests, then runs four isolated web/database/state stacks on ports 3220–3227. Playwright runs fully parallel and restores a pristine database and private state snapshot before every test, so no test depends on a prior mutation or timing. Interactive `demo:reset`, `demo:start`, and `demo:stop` reject this test token and still reject `CI=true`. Do not invoke the Playwright config directly as a substitute for the governed wrapper.

## Deliberately absent

The demo has no BM-014 corrections/revisions, workforce pay/logs/paydays/advances, reports/exports, POS or PNC integrations, fuel, EBT, lottery, notifications, dashboards, payment processing, production deployment, real onboarding, fake audit viewer, or tenant/location creation.

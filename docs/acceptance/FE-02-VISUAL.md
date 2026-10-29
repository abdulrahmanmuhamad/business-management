# FE-02 visual and workflow acceptance corrections

Task: FE-02-VISUAL. Starting SHA **80c91a0a6b53cf08c6f4ec983373f399936cf998**.
Original checkout `E:/Work/bm-frontend-redesign`, `codex/frontend-redesign`, clean.
Correction checkout `E:/Work/bm-fe02-visual-corrections`, branch
`codex/fe02-visual-corrections`, isolated at that exact prerequisite. No manager
changes existed in the inspected original working tree. No FE-03 work, subagents,
remote writes, PR, merge, deployment, external sends or production data.

Evidence root (ignored):
`.local/fe02-visual-37b7bcbc-41b5-4313-960f-a04bc5594e04/`.
The owner's attached request was read in full. The user later identified
E:/Work/frontend-design-reference/owner-overview.png; that actual owner concept
was opened and compared for shared visual styling, without importing owner-only
metrics, sample addresses or management controls into FE-02. Its SHA256 is
AA155DACC2B84E5D3C241D5052995B890C1CF5524FF7F5AA6E31F8CBE84F9249.
Both actual approved employee PNGs under
`E:/Work/frontend-design-reference` were opened: employee-home.png SHA256
`7C180DC7F76704E869B29F7EE2ECD0B6879AC699B41AD64A11C1E2BAB413C92F`;
weekly-calendar.png SHA256
`7DC5D73C1BDCC181AD4301AA9C80DEA635E0C942D55E325C36B230B742321525`.
README, scope/rules, permission matrix, decision register, current design and
FE-02/R1/R2/R3 acceptance boundaries informed this correction.

## Actual preview mismatch

`baseline.json` identifies the original serving checkout, source SHA, BUILD_ID,
build mtime and protected process identities. Employee preview 30671 was served by
Next PID33788, runner21628; worker3260 on30672. Original owner services were
Next20616 on30641 and worker11784 on30642. `before-preview-assets.json` records the
employee stylesheet's actual HTTP200. `before-home-440.png` is a fresh genuine-OTP
capture of that original service. The missing mobile footer and expanded seven-day
Home were also present in the approved source. They were implementation omissions,
not remedied by reloading CSS or rebuilding that candidate. The earlier FE-01
documentation explicitly deferred the five tabs to FE-02, but FE-02 never added
them. Owner-review CSS compatibility remains confined to the original checkout;
this isolated build does not touch its generated output or restart its services.

## Requirement → current behavior → correction → evidence

All entries below concern employee presentation. P1-03/04/05/07/08/09/10/11/12/13/
14/15/17/21 remain the underlying business requirements; no new authority is added.

| ID / requirement | Starting behavior | Correction / retained behavior | Evidence |
|---|---|---|---|
| VA-01 mobile primary navigation | Hamburger only; approved footer absent | Fixed Home / Transactions / Schedule / My Pay / More, outline icons, active tab, authorized links and modal More; desktop sidebar retained | New four-width browser checks; all employee page captures; native zoom proof |
| VA-02 safe area and reachable controls | No footer clearance contract | Safe-area padding, reserved main-content space, scroll margins, viewport-fit cover and content-resizing keyboard hint | Last-control geometry on each route; reduced-height focused-input screenshot at390/440; native200 geometry. Physical phone/IME keyboard is not claimed |
| VA-03 Home hierarchy and today's card | Greeting/actions existed; every today's shift expanded | Current/next published shift featured; additional-shift link leads to complete schedule; no invented hours or pay metric | Multi-location review dataset; Home captures and reference comparison |
| VA-04 compact weekly Home summary | Seven tall mobile day rows including empty days | Separate compact summary; desktop seven columns, narrow occupied-day strip, one source shift plus explicit additional count per day; quiet empty week; full agenda unchanged | Browser bound on summary height; screenshot comparison; existing full-calendar regression |
| VA-05 palette, typography and actions | FE-01 navy/teal tokens present | Preserved tokens; three icon actions; Upload POS text is stable regardless of capability | Home desktop/mobile references and actual screenshots |
| VA-06 vendor conditional fields | Already unmounted custom name for permanent vendor, cleared drafts and omitted inapplicable fields | Preserved, verified both directions; Other name remains payout metadata; shared directory creation remains separate settings-authorized command | Actual Cash/permanent and Check/Other POST payloads and DB-backed GET readback at all four widths; existing conditional unit tests |
| VA-07 Cash/Check | Check field conditional, optional under implemented contract | Preserved optional Check number; switching to Cash clears/omits it and switching back starts blank | New payload/browser checks and unchanged units/lifecycle journeys |
| VA-08 POS entry point | Home replaced Upload POS with reports/availability; no upload layout under denial | Home always opens explicit Upload POS section. Missing evidence authority shows labeled disabled date/responsible-shift/file fields and explanation, no upload or submit action | Zero network-command proof; disabled file/button checks; unchanged authorized POS upload/persistence suite |
| VA-09 Transactions / cash forms | Existing exact amounts, Reg/PNC/Liquid options, owner attribution, filtering/pagination/privacy | Preserved, now inside employee footer clearance; no machine picker or financial formula change | Existing employee/operations and R3 delayed-success matrix; transactions captures |
| VA-10 details/evidence/history / My Entries | Own-record history, correction window and record-bound evidence intake already present | Preserved; personal path and More access remain separate from live-location feed | Existing personal-history/authority tests; entries/detail screenshots |
| VA-11 Schedule | Fixed adjacent/overlap lanes, exact endpoint dialogs, agenda and full cursor traversal present | Preserved full schedule; Home summary is separate and cannot alter calendar geometry | Existing six calendar cases and R3 proofs in full gate; native200 dialog keyboard operations and schedule reference comparison |
| VA-12 leave/coverage | Disabled previews truthfully Coming soon | Preserved disabled controls; no POST, local fake record or approval state | Existing no-request test; schedule captures |
| VA-13 Hours | Own planned/recorded durations, breaks, corrections and retained former-location selector present | Preserved; More and Home retain access; footer and reduced viewport clearance added | Existing workforce/private paths; review log8h gross/30m break/7h30m net; Hours captures |
| VA-14 Pay / Advances | Own pay/configuration state and private requests/repayment history present | Preserved; My Pay primary tab, honest unconfigured pay, real private synthetic advance | Existing payroll/advance browser/security cases; review USD25.01 request; Pay captures |
| VA-15 POS/PNC/Fuel/EBT/Lottery | Authorized existing daily modules, enabled/disabled states and independent PNC periods present | Preserved; navigation does not infer grants; enabled EBT/Lottery review location; no fabricated provider input | Module captures; existing enabled-zero/missing/history/race and PNC browser matrix in full gate |
| VA-16 notifications/preferences | Real recipient-filtered inbox and preferences present | Preserved; reachable from More; footer clearance | Existing notifications/privacy cases; notification/preference captures |
| VA-17 account | Standalone page outside employee shell; no footer | Employee security page now uses BusinessShell with correct Account/More active state; original auth/passkey/profile controls retained | New route/nav test and account screenshots; existing auth/security tests |
| VA-18 / narrow shell | Inherited20rem minimum plus scrollbar caused whole-page overflow | Minimum removed only when employee shell exists; management unaffected | Required narrow/native200 measurements; no claim of complete accessibility conformance |
| VA-19 / workflow anchor clearance | Home upload title could be covered by the sticky location bar after fragment navigation | Employee cash/payout/upload/detail targets reserve9rem scroll-start clearance | All12 Home actions at390/440/768/1280 show headings below the header; final native200 POS check at768 outer width |

## Backend support and authority findings

Payout Other **is supported** for employees by the existing `create_payout`
command. The exact selected vendor identity or Other name plus invoice is required;
the frontend's existing `applicablePayoutFields` omits stale values independently
of field visibility. `create_permanent_vendor` instead requires settings authority
over `operations.vendors` at each bound location. The review employee receives
view/create/edit/cancel operations only, no vendor settings grant. The directory
fixture was created by its synthetic owner. No vendor management permission was
added to make employee payouts pass.

POS upload **is currently unavailable for the employee source path**:
`apps/web/lib/evidence-security.ts:evidenceLocationActionAllowed` explicitly
returns false for employee membership even with an accidentally delegated grant.
`posCapabilities` combines that evidence check with operations/report capabilities;
both evidence intake and responsible submission require it. The review and test
shifts include `pos_report` responsibility. Thus missing assignment is not the
cause. This is existing server policy/unsupported employee standalone intake,
not a missing POS API or a frontend-created denial. Manager/owner evidence and POS
flows already exist and are covered by unchanged browser cases. Future employee
source-intake enablement needs separately approved backend authority work. The
disabled screen describes current access; it does not simulate upload progress,
verification or success. Record-bound eligible own-entry attachments are a
different existing capability and remain available in My Entries.

Vacation/coverage request submission is **future functionality**. Existing
temporary access grants are not employee requests. Push/external email are not
configured in this local preview. No provider integration claim is made.

## Validation and preservation ledger

The required gate uses a new task-owned native PostgreSQL18.6 cluster on55832,
separate from preview55831 and all prior clusters. All nine final source/test/config
files are fingerprinted in `final-code-hashes.json`. New source is confined to
frontend files; migrations001–093, backend code, API/event/financial/worker semantics
are untouched. The first gate was intentionally interrupted during integration
after957/957 units passed, to finish the compact current/next shift card. Its log
and `full-gate-interrupted.txt` remain; it is not a complete-gate result.

| Command / check | Actual evidence |
|---|---|
| `corepack pnpm install --offline --frozen-lockfile` | Exit0;556 cached packages, supported frozen install |
| Initial repair-test checker | Exit0;types.log/.exit |
| Initial lint | Failed non-null assertions in new summary/test; corrected with explicit presence checks, no suppression;lint.log |
| Corrected lint | Exit0;lint-2.log/.exit |
| Initial focused browser | Four failed: ambiguous new disabled-button locator at three widths; actual compact-summary height failed at768. Both corrected without relaxing assertions;focused-browser.log |
| Corrected four-width browser |4/4,43.7s;focused-browser-2.log |
| Strengthened browser (Other persistence, last-control clearance, reduced viewport) |4/4,40.9s;focused-browser-3.log |
| Review builds and synthetic setup | Supported package builds and unchanged migrations in fresh local databases; raw build/seed logs retained |
| Native Chrome200 | OS shortcuts and Chrome accessibility Zoom200%, raw Chrome captures; no CSS zoom/DPR substitution. Navigation focus, all schedule Details at1280/768 outer widths, actual Check/Other USD6.78 persistence;native*.json/.png/.jpg |
| Original owner preservation | Both health endpoints, sign-in and all11 referenced assets:14/14 HTTP200; original PIDs retained;owner-runtime-*.json |

Final gate results, visual index and exact final commit are recorded in the
completion section after execution. No retries, required-test exclusions,
assertion weakening, compiler relaxation or deadline increases are authorized.

## Local review and rollback

Correction preview: `http://localhost:30721/sign-in`; worker30722 disabled;
preview cluster55831. `review.json` identifies synthetic Sam, two locations, six
published shifts during Oct26–Nov1, three cash records, Cash/permanent and
Check/Other payouts, the recorded time log and private advance. These are fixture
facts, not live business evidence or physical attendance. Original owner30641/30642
and prior employee30671/30672 retain their own databases and processes.

Only ignored setup/runtime/evidence files and the documented synthetic data are
needed locally; no migration/configuration deployment is required. Rollback is a
revert of this frontend correction and rebuild. It does not rewrite business data.
Independent lead/QA approval remains required before merge. The next task is
independent review of FE-02 visual corrections; FE-03 remains paused for this task.

### Final visual audit and additional receipts

The final source additionally removes the agenda date label's five-row span;
each day now occupies only the grid rows required by its actual shifts. No time
calendar track, overlap lane, endpoint or dialog rule was changed. Compact Home
time ranges omit repeated timezone text visually; the full location/timezone and
endpoint label remains accessible on the link and in Schedule. The six unchanged
calendar tests plus the four new visual cases passed **10/10 in1.4m** on this
source (`verified-focused.log/.exit`), including narrow/enlarged/adjacent/overlap
checks. `verified-build.log/.exit` is the corresponding production build.

The second gate also passed957/957 units, then was intentionally interrupted for
these final visual findings. `full-gate-final-interrupted.txt` records this; neither
interrupted run supplies a full-gate pass. The final frozen code inventory is in
`verified-code-hashes.json`. The completed focused test database was preserved by
rename as `bm_visual_focused_test` before creating a fresh literal `bm_test` for
the complete gate on55833. No database was dropped or reset by that operation.
The prior interrupted gate cluster55832 was stopped and its data retained.

`verified/screenshots.json` indexes83 genuine page-state captures:14 routes at
390,440×956,768,1280 and1440, plus detail/evidence/history, private advance detail
and mobile More states. `verified-screenshot-index.json` adds dimensions and
SHA256 for captures, native Chrome proof and four labeled comparison sheets:

- `verified/comparison-home-mobile.png`: approved phone crop / original preview /
  corrected440×956 first viewport.
- `verified/comparison-schedule-mobile.png`: approved phone crop / corrected agenda.
- `verified/comparison-home-desktop.png` and `comparison-schedule-desktop.png`:
  full approved reference beside the corrected desktop first viewport.
- `verified/comparison-owner-style.png`: the user-supplied owner concept beside
  actual employee Home for palette, surfaces, typography and shared brand only.

The before/after previews use different isolated synthetic datasets; these are
structural comparisons, not equal business snapshots. The retained location
selector, truthful UTC labels, longer synthetic names and actual multiple shifts
explain necessary content differences from the concepts. Raw full-page images
remain available; contact sheets are explicitly first-viewport thumbnails.
The user-supplied owner-overview.png was also inspected as a shared-style reference; it depicts the owner dashboard rather than an employee phone viewport.

`verified/authority-probe.json` confirms a real OTP-authenticated employee has a
`pos_report`-responsible shift. A correctly shaped standalone evidence request
returns the intentional masked404 NOT_FOUND; separate directory creation returns
403 FORBIDDEN / "Vendor access is not authorized." The existing vendor directory
is identical before/after. Supported Other payout creation is independently
persisted by the browser cases; no grant was broadened.

`verified/safe-area.json` records actual browser emulation: bottom inset34px adds
exactly34px to the fixed bar and main padding, with no page overflow; at440×500
the focused payout amount remains above the bar. Physical devices/IME remain
unverified. The first ignored probe used a nonexistent protocol method and failed;
`safe-area-initial.mjs`/`safe-area.log/.exit` retain that diagnostic. The corrected
probe uses the documented `Emulation.setSafeAreaInsetsOverride`; it passed without
changing product code (`safe-area-2.log/.exit`).

Final native proof is labeled `verified-native200-*`, with Chrome's own Zoom200%
tree/screenshots under `verified/native200-*`. CSS zoom and visual viewport scale
remain1; devicePixelRatio2.5 is an observed host result, not a zoom substitute.
Navigation focus/escape, all schedule Details at1280/768 outer widths, actual
Check/Other payout save receipts, Hours/Pay/POS layouts and width geometry were
re-executed. Earlier `native*` and `final-native*` receipts are retained intermediate
evidence, not silently relabeled as final-source executions.

### Review entry points and retained examples

Open **http://localhost:30721/sign-in** and use
`sam-389e2f90-9712-434b-b386-0f0caa5b1562@example.invalid` (synthetic Sam).
Click **Send one-time code**, then in PowerShell:

Use a private window or separate browser profile for this preview so localhost
session cookies do not replace an existing owner-preview browser session.

```powershell
Set-Location E:/Work/bm-fe02-visual-corrections
$previewRoot = Get-Content .local/fe02-visual-current.txt
. (Join-Path $previewRoot 'preview-env.ps1')
$email = (Get-Content (Join-Path $previewRoot 'review.json') -Raw | ConvertFrom-Json).email
$uri = 'http://localhost:30721/api/test/otp?email=' + [uri]::EscapeDataString($email)
(Invoke-RestMethod $uri -Headers @{Authorization="Bearer $env:AUTH_TEST_CAPTURE_TOKEN"}).otp
```

Enter the captured code and **Verify and sign in**. OTP is local capture only;
external sends are disabled. No passkey/privileged-write bypass is added.

1. [Home](http://localhost:30721/?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db)
2. [Transactions](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=cash)
   and [My Entries](http://localhost:30721/my-entries).
3. [Reg Safe / PNC Safe / Liquid Cash](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=cash#cash-entry).
4. [Cash/Check payout and vendor/Other](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=cash#new-payout).
5. [Details / evidence / history](http://localhost:30721/my-entries): select the
   USD12.34 Check/Other record. This existing page has no record-specific deep URL.
6. [Schedule and mobile agenda / disabled leave and coverage](http://localhost:30721/schedule).
7. [Hours](http://localhost:30721/workforce?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db).
8. [Pay and private advances](http://localhost:30721/pay?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db).
9. [Upload POS](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&module=pos#upload-pos),
   [PNC](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&module=pnc),
   [Fuel](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=fuel),
   [EBT](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=ebt),
   [Lottery](http://localhost:30721/operations?location=0ae7b44a-30ad-438e-9dc1-5dba57ed72db&date=2026-10-29&module=lottery).
10. [Notifications](http://localhost:30721/notifications),
    [preferences](http://localhost:30721/notifications#notification-preferences),
    [account](http://localhost:30721/account/security).

Useful synthetic examples: business date Oct29; schedule week Oct26–Nov1 across
locations A/B (UTC); Reg Safe123.45, PNC500.00, Liquid75.00; Cash/permanent
supplier42.50; Check/Other12.34; native Check/Other6.78 verification records;
Oct26 time log8h gross,30m break,7h30m net; private advance25.01. Native executions
retain their additional synthetic payouts. Pay configuration is intentionally
unconfigured; no earned wage is fabricated. POS/PNC source files and reconciled
reports are not seeded. Transactions currently have no linked attachments, so
their evidence panels truthfully show the empty state. EBT/Lottery are enabled
but submissions are initially missing. Richer source-upload examples require a
separately configured authorized manager/owner login; no such browser credential
or new authority is supplied here. The worker is intentionally disabled, so queued
verification/delivery is not promised by this retained review runtime.

Stop only this correction preview (add `-StopDatabase` to stop its own55831 cluster):

```powershell
$previewRoot = Get-Content E:/Work/bm-fe02-visual-corrections/.local/fe02-visual-current.txt
& (Join-Path $previewRoot 'stop.ps1')
```

Restart from a fresh terminal; it uses retained data and starts only this cluster
if needed:

```powershell
$previewRoot = Get-Content E:/Work/bm-fe02-visual-corrections/.local/fe02-visual-current.txt
& (Join-Path $previewRoot 'start.ps1')
```

Do not use the default `dev:infra:stop` for these isolated clusters. Review scripts
guard ports/process identity and do not reset or reseed retained data.

### OCR prerequisite correction discovered by the required full gate

`full-gate-verified.log/.exit` completed957/957 units and **957/959 integrations**
in1308.50s, then exited1. Both failures are the unchanged `pnc-image.test.ts`
genuine-local-runtime cases and report exactly
`PNC OCR requires absolute local Python and package paths.` The isolated shell
had copied `.env.example`, whose optional OCR paths are commented out; no `.env`
or implicit dependency path was borrowed from the original checkout. This is a
retained failed full-gate attempt, not a pass or a claimed frontend regression.

The already installed Python3.12.10 and pinned rapidocr-onnxruntime1.4.4 /
onnxruntime1.31.0 packages were copied to task-owned ignored `.local/python312`
and `.local/rapidocr`. Both `PNC_OCR_PYTHON` and `PNC_OCR_PACKAGES` are now explicit
absolute paths in this task's ignored environment helpers. No package was
downloaded, version upgraded, original runtime changed, provider contacted, worker
behavior changed or deadline increased. `ocr-model-hashes.json` records the three
model hashes; the unchanged Python adapter also enforces their integrity and
runtime versions. `ocr-runtime-probe.log/.exit/.json` passes the real adapter on
authored synthetic image bytes, reading D000012 and exact total123456 under the
existing20-second bound.

The failed test database was retained as `bm_visual_ocr_missing_test`; focused OCR
verification and the corrected complete gate use fresh literal `bm_test`
databases. Source and test assertions remain frozen throughout this configuration
correction. Final results below supersede neither failed nor interrupted receipts.

`ocr-focused.log/.exit` then passed the unchanged image integration file **6/6
in18.67s**. Its database is retained as `bm_visual_ocr_focused_test` before another
fresh `bm_test` is used for `full-gate-complete.log/.exit` with the explicit pinned
runtime. `complete-gate-settings.json` records the environment; the code freeze
recheck is9/9. Neither OCR implementation, test assertion nor timeout changed.

Eight additional uncropped browser screenshots under `verified/viewport-*` use
exact390×956 and440×956 viewports (`viewport-screenshots.json`); these complement
the full-page images and labeled comparison crops. The stop/restart helper was
actually exercised: initial safe refusal exposed PowerShell's automatically parsed
JSON UTC DateTime being reparsed without its zone. The ignored helper now handles
the DateTime type directly, retaining the exact process/path/creation-time guard.
The corrected stop removed only30721/30722, retained55831, and restart returned
web/database readiness200; protected30641/30642/30671/30672 remained unchanged.
`stop-helper.log`, `stop-helper-2.log` and `stop-restart-before.json` retain the
attempts. No application source change was required for this local helper repair.

The uncropped POS capture exposed one final presentation omission: following
Home's `#upload-pos` link positioned its heading under the sticky location bar.
The employee cash/payout/upload targets and focused record panels now have9rem
scroll-start clearance. This scoped CSS adjustment occurred before the corrected
complete gate's build/browser stages; it changes no layout, API, authority or
financial behavior. `verified-code-hashes-before-anchor.json` retains the previous
freeze; the replacement inventory differs only for employee.css. Final viewport
and anchor-specific proof is captured against the rebuilt result, rather than
mislabeling the earlier obscured screenshot as acceptance evidence.

## Completed validation and exact inventory

**Corrected complete `corepack pnpm check`: exit0**
(`full-gate-complete.log/.exit`, `complete-gate-settings.json`):

- Environment, lint, workspace and repair-test typechecks: pass.
- Contracts:19 event bindings,208 schema examples,59 semantic examples: pass.
- Unit tests: **957/957 across74 files**,102.76s.
- Integration tests: **959/959 across82 files**,1237.35s, including the unchanged
  Foundation POS deadlock compatibility/concurrency and genuine local OCR cases.
- Production build: pass; includes final employee anchor CSS.
- Browsers: **267/267**,14.6m, one worker, zero retries. Includes all six unchanged
  calendar cases, all12 R3 delayed-success/zero-Lottery proofs, the four new visual
  acceptance cases, all five health cases and existing employee/private/POS/PNC/
  Fuel/EBT/Lottery/recovery/notification/security/workforce journeys.

`anchor-proof.log/.exit` and `verified/anchor-proof.json` additionally pass all12
Home action targets across390/440/768/1280, with actual heading/header rectangles.
`native200-anchor-pos768.json/.png` and `verified/native-anchor200-*` confirm the
final clearance at native Chrome200%, client/scroll width377/377, CSS zoom1 and
visual viewport scale1. The four-width matrix, safe-area34px simulation and
reduced-viewport focused-input proof remain separately bounded evidence. No
physical device/IME or universal accessibility conformance is claimed.

Earlier83 page captures and intermediate comparisons are retained before the
final refresh under `verified-before-anchor-refresh/`; the final `verified/`
images are refreshed against the rebuilt CSS, including exact viewport captures.
The signed-in final smoke, final BUILD_ID, resulting local commit SHA, clean
checkout states, code hashes and protected process/listener identities are in the
ignored `final-smoke.json` and `final-receipt.json`. This record's containing
commit is the separately reviewable local correction; no remote action is taken.

Exactly **11 paths** comprise the correction:

1. `apps/web/app/account/security/page.tsx` — employee shell/account active state.
2. `apps/web/app/app-shell-interactions.tsx` — employee footer and existing More dialog.
3. `apps/web/app/business-shell.tsx` — employee shell composition, account state.
4. `apps/web/app/employee-home.tsx` — compact featured shift/weekly summary and Upload POS.
5. `apps/web/app/employee.css` — footer/safe-area/clearance/summary/agenda presentation.
6. `apps/web/app/layout.tsx` — viewport-fit and content-resizing keyboard hint.
7. `apps/web/app/pos/pos-client.tsx` — truthful disabled upload layout.
8. `tests/e2e/fe02-visual-acceptance.spec.ts` — four genuine employee visual/workflow cases.
9. `tsconfig.repair-tests.json` — includes the new test without excluding prior roots.
10. `docs/design/FRONTEND-REDESIGN.md` — current employee presentation contract.
11. `docs/acceptance/FE-02-VISUAL.md` — matrix, evidence, actual failures and handoff.

All other tracked paths, including migrations001–093, backend authorization,
database/domain/worker code, API/event schemas, financial calculations, package
versions and lockfile, are unchanged. No schema/API/event change or release
migration/configuration is introduced. The full-gate test cluster55833 is stopped
with its databases retained after zero client connections; preview55831 remains
running. Original owner55641/30548,30641/20616,30642/11784 and earlier employee
55821/25928,30671/33788,30672/3260 are protected. Owner health/sign-in/all11 assets
remain14/14 HTTP200; original build ID and clean source state are unchanged.

Rollback affects only frontend presentation/tests/docs via a normal revert and
rebuild, with no data rewrite. Remaining limitations are current employee source
upload authority, intentionally unconfigured review payroll/source files,
unverified physical device/IME behavior and independent human visual acceptance.
Next dependency-ready task: independent QA of this FE-02 correction. FE-03 remains
paused; no push, PR, merge, deployment or production release is authorized here.

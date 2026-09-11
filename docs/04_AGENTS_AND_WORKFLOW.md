# 4. Codex agent selection and coordination

## Product distinctions
Codex is the coding environment. The named roles below are custom task assignments, not separate products you need to buy and not agents deployed inside Business Management. Runtime document processing is a separate application capability.

OpenAI's current model documentation lists Astra (`gpt-6-astra`), Sol (`gpt-5.6-sol`), Terra (`gpt-5.6-terra`) and others. Availability depends on account/client; confirm in the local picker. Cloud chats do not currently offer the same model selection [S1]. Use local app/CLI sessions for exact control. Fall back from Astra to Sol for demanding work when unavailable; do not invent a model ID.

| Agent | Recommended model / effort | Files/work owned |
|---|---|---|
| BM Lead / Integrator | Astra Extra High; Sol High fallback | Requirements, decisions, contracts approval, coordination, integration and release gate. Sole owner of root dependency changes unless delegated. |
| BM Foundation | Sol High | Database/schema/migrations, identity, scoped permissions, support grants, shared monetary/time primitives. Sole migration writer. |
| BM Operations | Sol High | Safe drops, payouts, fuel, EBT, lottery, daily business-state and reconciliation domain/services. |
| BM Workforce | Sol High | Schedules, recurring/override shifts, time logs, grace windows, own-history permissions, rates/paydays/basic pay. |
| BM Ingestion | Sol High | Private evidence, PNC parsing/OCR, runtime extraction schema/validation, jobs, retries, source connectors and notification workers. |
| BM UI | Sol Medium; High for state/permission complexity | Responsive screens/components, forms, role-specific rendering, operational export presentation. No independent business-rule implementation. |
| BM QA | Astra Extra High or Sol High | Independent local/test-database acceptance and regression tests; review authorization, clocks, rounding, revisions, duplicates and privacy. No silent production-code fixes. |
| BM Release | Terra High; escalate difficult issues to Sol | Local/staging setup, CI, health/monitoring, backups/restore, build/deployment runbooks. No production deployment without approval. |

Terra or Luna can handle narrow read-only fixture inventory/documentation tasks. Do not give schema, permissions or financial-rule ownership to the cheapest agent merely to save tokens. These recommendations are our allocation, not a measured comparison on this repository.

## How many at once
Start with Lead alone for M0; use read-only help for review. During implementation, allow up to three write agents on independent scopes, plus a reviewer. Rotate the eight roles rather than launching eight simultaneous writers. OpenAI documents both custom subagents and their increased usage, and cautions about parallel edits [S2].

## Branch/worktree policy
One worker task = one branch + separate Git worktree + declared allowed paths. Worktrees isolate code checkouts, not databases [S3]. Give each active worktree its own environment file, dev database, queue namespace, object prefix and port set.
Suggested branches: codex/m1-foundation, codex/m2-workforce, codex/m3-operations, codex/m4-ingestion, codex/m5-ui, codex/m7-qa. These are planned names, not existing branches.
Do not branch all tasks before M0/M1 contracts and baseline are merged. New task branches start from the latest green approved main. Never have agents work simultaneously on one branch or production database.
Foundation is sole SQL/auth/queue-migration writer. Others send a schema-change request to Foundation; schema changes merge first, then dependent workers update from main. Lead serializes shared contracts/root package/lockfile modifications. UI may use generated mocks while awaiting backend routes; production never silently uses those mocks.

## Human/agent loop
1. Lead selects the next dependency-ready ticket and writes its scope/allowed paths/acceptance tests.
2. User opens the task worktree in Codex and selects the recommended available model/effort.
3. Worker reads repository AGENTS.md and canonical rules, inspects current files, implements only the ticket, and runs its tests.
4. Worker records changed files, migration/config implications, actual test commands/outcomes, untested external paths and remaining issues. It provides the commit/branch when commits are authorized.
5. QA reviews independently in local/staging fixtures; security testing is confined to the owned project/test environments.
6. Lead resolves findings and reruns combined checks on the merged candidate. User approves merge/release. External credentials, installations and deployments remain explicitly controlled.

Current Codex supports project AGENTS.md and project-scoped agent profiles. Optional templates in this pack follow the documented schema, but have only been parsed as TOML here; verify against the user's installed version [S2,S4].

## Task completion template
Task ID / branch / base commit.
Requirements implemented and exact changed files.
Schema/API/event changes and compatibility.
Commands actually executed; pass/fail/blocked; no invented coverage.
Browser scenarios/screenshots where UI changed.
Data/privacy impact and rollback plan.
Remaining risks and next dependency-ready ticket.
Do not say 'complete' when a browser was not run or a claimed live integration used only a mock.

# M0 specification and contract freeze

Version: 0.2.0-amended. Prepared September 10, 2026 (America/New_York). Task: M0 / BM-001 through BM-004. Status: M0 direction approved; authoritative amendment incorporated. BM-005 is explicitly not authorized or started.

This directory is the amended M0 baseline. The 14 authoritative decisions in [11_AMENDMENT.md](11_AMENDMENT.md) override conflicting earlier proposals, including the original planning pack. Accepted requirements/defaults are distinguished from remaining technical proposals. M0 direction approval does not authorize BM-005 or assert implemented software, adapters, tests or deployments.

## Review order

1. [Requirements and traceability](01_REQUIREMENTS.md)
2. [Permissions](02_PERMISSIONS.md)
3. [Entity model and migration plan](03_ENTITY_MODEL.md)
4. [API and event semantics](04_CONTRACTS.md), [OpenAPI](contracts/openapi.json), [JSON Schema](contracts/schemas.json), [event catalog](contracts/events.json)
5. [Decision register](05_DECISIONS.md) and [dependency proposal](09_DEPENDENCIES.md)
6. [Ordered tickets](06_TICKETS.md)
7. [Acceptance specification](07_ACCEPTANCE.md) and [target schedule and blockers](08_SCHEDULE_AND_BLOCKERS.md)
8. [Completion and actual validation record](10_COMPLETION.md) and [amendment report](11_AMENDMENT.md)

## Source inventory and precedence

Read AGENTS.md and README.md first, then docs/01 through docs/07 in numerical order. Also read `../reference/Business_Management_Implementation_Plan.md` (combined planning pack) and `../reference/owner/Business_Management_Owner_Feature_Report.docx` (September 7 owner draft). The DOCX body, tables, header and footer were extracted read-only; it contains no embedded media. No Word layout review or editing was needed to read its requirements. The task instruction is `../../prompts/00_START_M0.txt`.

The September 10 scope moves full accounting, loans, document libraries and broad automation into P2, despite their earlier launch placement in the owner draft. Current P1 still includes daily operations, time/pay basics and real targeted PNC extraction. Earlier cash-transfer approval rules do not apply to safe drops or private advances. Old prototype code and the historical audit files named by the owner draft were not supplied and are not treated as evidence.

## Initial repository inspection

`D:\business-management` is an existing Git repository. Branch: `master`. Base: `f88a114aa75637fb84d751d58c6b64e17a3b808b` (`chore: add Business Management implementation plan`). Initial `git status --short --branch` showed no uncommitted changes; one existing worktree. Existing content: AGENTS.md, README.md, docs/, prompts/, templates/. No application packages, migrations or tests existed.

Only new M0 specification files are written under docs/m0/. No existing source file, Git ref, remote, customer account or runtime environment is changed. The task's explicit documentation-only write boundary is used for this single Lead draft; implementation workers must use isolated branches/worktrees/environments. Two specialists provide read-only review, with the Lead as sole writer.

## Review boundary

D-xx now records accepted decisions separately from residual proposals; B-xx identifies actual missing setup/evidence. Production-provider choice is not a BM-005 prerequisite. The next recommended task remains BM-005 in [06_TICKETS.md](06_TICKETS.md), but the user explicitly requires this amendment pass and a stop before starting it. No M1 work is authorized by this artifact.

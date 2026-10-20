# 6. Decisions to record in M0

Do not restart the questionnaire. Codex should carry forward confirmed business choices and document remaining semantics once. The latest user request changes priority, not every prior product rule. Rows below separate proposed technical defaults from data needed from the owner.

| Item | Proposed rule / required evidence | Consequence |
|---|---|---|
| P1 stack | Next.js modular monolith + worker, PostgreSQL/Kysely, Better Auth, pg-boss, private objects | Proposal for approval before coding; do not silently switch later. |
| Schedule grace | Configurable 30 minutes before / 60 minutes after, per published assignment | Accepted approach; boundary tests and mid-session revocation required. |
| Late corrections | Original 36h self/authorized-manager edits, owner afterward; own-history endpoint survives expired shift access | Record the exact clock/permissions in the spec; older C6 wording was ambiguous. |
| Closing a day | Submission, completion, reconciliation and review independent | Report uploads do not erase correction rights or force premature PNC status. |
| Liquid Cash | Preserve requested label; owner identifies whether counted cash-on-hand or a destination movement | Do not count the same cash twice or assume its accounting category. |
| PNC evidence | Owner supplies redacted genuine machine reports showing report ID/interval/total and where possible timestamped drop examples | No claim of live machine-format compatibility without it. |
| PNC cutoff | Local 22:00 to next local 22:00, half-open; machine explicit interval recorded and checked | Not necessarily 24 elapsed hours at daylight-saving change; not calendar-day grouping. |
| Invoice/check fields | Vendor invoice no required; reject missing rather than invent. Check-number policy explicit | Avoid conflicting 'required if available' wording. |
| Fuel/lottery daily authorship | Contribution-level writes and manager-correctable ownership; configurable closing-shift responsibilities | Shared worksheet does not mean employees may overwrite others. |
| PNC upload responsibility | Owner/manager configures it independently of POS report shift when needed | Its period may not align with ordinary day close. |
| Unreadable extraction | Needs Attention, no guessed financial amount; valid outputs auto-post | This is not mandatory human approval for every valid record. |
| Expense/transfer terms | P1 employee payout uses Cash/Check. P2 'cash transfer' is NOT automatically a PNC Safe drop | Before P2 approval timers, choose scope, material-edit behavior, rejection treatment, receipt semantics. |
| Full financial statements | Open balances, valuation and accounting basis supplied/approved for P2 | P1 operational summaries are not called a certified P&L/balance sheet. |
| Scheduling/payroll | Separate location administration, configurable legally applicable employer/workweek calculation | Do not encode a blanket cross-location overtime exclusion. |
| OTP recovery | Passkeys for privileged access; fallback/recovery must not bypass privilege protection | Verify auth flow during M1, not at launch. |
| Performance/recovery | Set measurable response, queue-latency, recovery-point and recovery-time targets in M0 | User's 'nothing' in prior P5 is not acceptance of no backups. |
| Dependencies | Actual owner account permissions, report samples, document formats and 7-location configuration | Required before calling adapters or locations ready. |

All product defaults and unresolved matters remain visible in docs/decisions; none should become a hidden conditional in the UI.

D-43 (owner-confirmed 2026-10-15): genuine closing-receipt fields, America/New_York source bounds, exact Day Totals / Total, explicit Report Number and owner-configured tenant-unique Site Name are recorded in the canonical [M0 decision register](m0/05_DECISIONS.md). See the [BM-018 acceptance record](acceptance/BM-018.md) for actual local evidence and open QA/owner-review gates; this is not acceptance or deployment approval.

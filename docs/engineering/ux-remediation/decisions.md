# Design and process decisions (UX remediation program)

Each entry: decision, reason, consequence. Routine engineering choices are not listed.

## D-UX-01: Stacked, reviewable PRs; no self-merge, no deployment
Each work item is one PR whose base is the previous item's branch (`ux/fx-00-baseline` → `ux/fx-01-my-pay` → …), matching the
repository's stacked-branch practice (#253–#262). `AGENTS.md` requires lead/QA approval before merge and human approval before a
production release, so this program opens PRs and records hosted CI but **does not merge, deploy, or run staging workflows**.
Consequence: "Released" status is not reached by this program; FX-14's rollout is an owner action.

## D-UX-02: Authoritative gate is hosted CI
The session cannot run the pinned Node 24.21.0 / PostgreSQL 18.6 (see README §2). Local runs on Node 22 / PostgreSQL 16 are focused
development evidence. Every PR's acceptance cites its hosted `BM quality` result on the PR head SHA.

## D-UX-03: Partner work is not touched
Open PR #263 (`ops/staging-prune-step`) edits the root-owned staging helper and deploy workflow. Operational changes in OP-01/OP-02 add
new files and document the helper/workflow lines to add after #263 merges, instead of editing the same files concurrently.

## D-UX-04 (FX-01): Reuse the shared read hook; key by workspace
My pay uses the existing `useAuthorizedRead(..., { refreshOnSave: true })` and the existing refresh signal (save here or in another tab,
return to screen, back/forward, 30 s). No new timer. The page keys the component by `user:tenant`, so a business switch remounts it and the
hook's generation guard discards any late answer. A manual "Check again" always runs, and an older in-flight answer is ignored when a newer
check has started.

## D-UX-05 (FX-01): Payday wording
Period end is the scheduled payday, not evidence of payment. Headings say "Payday {date}"; the paid figure reads "Paid so far · Nothing yet"
when nothing is recorded; payment lines say "Payment recorded {actual payment date}". Schedule text says "Weekly, payday Friday". No pay
calculation or period rule changed.

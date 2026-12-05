# OP-01: recovery position inventory (dated 2026-12-05, America/New_York)

Status: **Blocked on host/provider access** for a fresh inspection. Everything below is either verified from durable evidence that
could be read from this session (repository code, the tracked runbook, GitHub Actions logs of the 4 Dec staging runs) or labelled as
historical or unknown. Nothing here counts a local timestamp or a same-host copy as off-host recovery. Targets (D-11): **RPO ≤ 15 min,
full-service RTO ≤ 4 h**.

## What can be recovered today, and from where

| Item | Position | Evidence | Freshness |
|---|---|---|---|
| Coordinated database + private-evidence backup set (age-encrypted dump, evidence tar, encrypted manifest) | Exists **on the staging host only** (`/opt/laila26/backups`) | `infra/staging/bin/backup.sh`; runbook §Backup | — |
| Newest set observed | `20261204T055111Z-3f8047655398` (release `3f80476`, migration 233), authenticated with the offline identity, **verification receipt recorded** | Actions run 47276876447 log ("Authenticated encrypted backup set verified", "Backup verification receipt recorded") | Taken 2026-12-04 05:51 UTC. At this inventory (2026-12-05 ~06:00 UTC) it is **≈24 h old**, so the RPO target is not met unless a newer set exists |
| Earlier sets listed by the same run | `20261201T072045Z-66f21996d7f3`, `20261201T071302Z-66f21996d7f3` | same log (`ls -1t … \| head -3`) | 1 Dec 2026 |
| Scheduled backups | A daily timer (03:17 UTC) and an alert timer are **defined** in the repository (`infra/staging/systemd`). Whether they are **installed and enabled on the host is unknown from here.** The 4 Dec sets were taken manually by the deploy workflow. | repo; run logs | Needs a host check |
| Off-host copy | **None.** No provider is configured: DigitalOcean Spaces was approved by the owner on 27 Nov but needs DigitalOcean access. No `offhost-verified` marker can exist. | runbook §Backup (28 Nov) | Gap |
| Online (no-pause) capture for ≤15 min RPO | Code exists (`ops/online-backup-boundary.mjs`, `ops/online-backup-set.mjs`, signed publication, read-only retrieval protocol). It is **not installed or scheduled**, and no signing key is provisioned. | `docs/runbooks/online-backup-engineering.md` | Gap (OP-02) |
| Restore drill | Disposable-database restore on the **same host** measured 32 s with all 519 referenced files matched (28 Nov, historical). **No separate-host full-service drill has been performed.** | runbook table (28 Nov) | Gap (OP-03) |
| Backup alerts | `ops/backup-alerts.mjs` produces technical events for a bound owner account. **No delivery integration**; delivery has never been evidenced. | online-backup runbook | Gap (OP-02) |
| Application rollback images | The owner's `docker image prune -af` on 4 Dec removed the previous release's images. Rolling back before `3f80476` needs a rebuild until the next deploy (PR #263 adds a prune that keeps them). | project doc STAGING-DEPLOY-RECORD-2026-12-04 | Note |
| Recovery credentials | The offline age identity and owner-held operator access exist per the runbook. Their current custody **cannot be verified from here.** | runbook | Needs owner confirmation |

## Measured position against the targets

- **RPO:** not met. At best one coordinated set per day if the timer is installed, otherwise manual sets only. The newest known set is ≈24 h old, and everything is on one host.
- **RTO:** unmeasured for a separate host. A same-host restore of the database and files took 32 s (historical); full-service recovery (images, configuration, workers, TLS) has never been timed.

## Precise owner actions (minimum needed)

1. **Fresh host facts (5 min):** on the staging host run `bash infra/staging/bin/recovery-status.sh` (read-only, added here). Add its output to this file with the date. That replaces every "unknown" above with observed values. Alternative: after PR #263 merges, approve adding a `recovery-status` step to `laila26-release` and the staging workflow (one `case` line each; see the OP-01 PR).
2. **Off-host target (OP-02 prerequisite):** create the approved DigitalOcean Spaces bucket (versioning on) and a write-only key scoped to that bucket, and a separate read key for recovery. Install them as host secrets per `docs/runbooks/staging-deployment.md` §Configuration. Do **not** paste keys into chat or tickets.
3. **Separate recovery host (OP-03 prerequisite):** authorize a temporary isolated Droplet for one drill, plus the offline age identity custody for that drill.
4. **Alert delivery:** confirm the recipient (owner account email) and authorize one test alert send through the existing mail provider.

## Session evidence

- Inspected: `infra/staging/**`, `docs/runbooks/staging-deployment.md`, `docs/runbooks/online-backup-engineering.md`.
- Downloaded logs of GitHub Actions runs 47276876447 (backup) and 47277201285 (status) with read-only API access.
- Did not run: any staging workflow (each needs the owner's environment approval), any host command, any provider call.

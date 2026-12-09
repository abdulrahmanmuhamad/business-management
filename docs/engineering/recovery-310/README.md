# Recovery310 source preservation

ARCHIVE ONLY: never merge this branch into main. This backup captures 42 original worktree heads and byte-verified uncommitted changes in five worktrees (45 files). Original workspaces were not reset or modified. WIP snapshots are unreviewed and must be reconciled against current main before reuse.

The manifest maps original branches/workspaces to exact commits and WIP snapshots. The bundle is split into ordered binary parts to persist through the authenticated GitHub connector; ordinary command-line Git push was unavailable. Bundle bytes: 472919. SHA256: c8f094cb5f169df9861bc7cfda3b7ade989351f0c9407e38c14b0b15924233e4.

To recover, clone the project with full main history, check out this archive branch in a separate directory, concatenate bundle-parts/*.part in filename order into recovery-310.bundle, verify its SHA256, and run git bundle verify recovery-310.bundle. Fetch refs/heads/archive/recovery-310-checkpoints from the bundle into a LOCAL recovery ref. Do not merge the archive into application main. Each original committed head and every WIP snapshot is reachable from that archived ref; restore a selected snapshot into an isolated worktree and compare it against current main. The bundle excludes objects already reachable from main976dd5a2, so full repository history is a prerequisite.

The owner confirmed all other Gas Station coding chats stopped. This is preservation evidence, not independent validation, deployment or production approval. SMS stays held. See issue310 for the sequential task order.

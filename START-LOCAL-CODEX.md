# Continue Business Management locally

The reviewed code checkpoint and complete task plan are in this branch. No manual recovery ZIP or bundle import is needed after cloning this branch. The authenticated GitHub publisher stores an exact source-tree snapshot; all 71 original local commits through the reviewed handoff are also preserved in `docs/completion/execution/original-local-history.bundle`, with identities/checksum in `history-preservation.json`. Local Codex verifies/imports that history into a separate local preservation ref during bootstrap without replacing the checked-out source or main.

Clone the exact review branch into a new destination, preserving any existing folder:

```powershell
if (Test-Path -LiteralPath 'A:\Work\business-management') {
    throw 'Project folder already exists. Preserve it and have Codex inspect the existing clone.'
}
git clone --config core.autocrlf=false --config core.longpaths=true --branch codex/completion-handoff-20261210 https://github.com/abdulrahmanmuhamad/business-management.git 'A:\Work\business-management'
if ($LASTEXITCODE -ne 0) { throw 'Clone failed. Stop and inspect the error.' }
```

Open this repository folder in local Codex. On the owner's Windows computer the chosen folder is `A:\Work\business-management`. Read and send the complete prompt in [LOCAL-CODEX-START.txt](docs/completion/execution/LOCAL-CODEX-START.txt). If the installed Codex supports Goals, use its `/goal` command with that prompt; otherwise use it as a normal instruction and checkpoint/resume through the same tracker.

| Source | Location |
|---|---|
| Full original execution command, completion DOCX and 52-item CSV | `docs/completion/sources/` |
| Remaining 80-task plan | `docs/completion/execution/PLAN.md` |
| Task list, acceptance, prerequisites and gates | `docs/completion/execution/TASKS.csv` |
| All 56 parents and direct 189-source-entry mapping, plus historical evidence | `docs/completion/execution/task-register.json` |
| Existing implementation/evidence register | `docs/completion/requirements.json` |
| Latest exact code-checkpoint gate and its limits | `docs/completion/execution/validated-code-checkpoint.json` |
| Owner-readable progress | `docs/completion/execution/STATUS.md` |
| Restart handover | `docs/completion/execution/RESTART.md` |

The source code is the reviewed de5545e6 checkpoint plus handoff documentation. Later documentation does not turn its historical local test results into fresh hosted or Windows evidence. None of the broad 56 parent requirements is declared fully accepted merely because a bounded increment exists.

Before running setup or migrations, verify the pinned toolchain and independent loopback/Docker resources using `docs/runbooks/development.md`. Use synthetic data and captured providers. Inspect any automatic local setup script and inherited environment before enabling it. There is no live environment file in this handoff.

`staging.laila26.com` is LIVE. A review-branch push is not approval to merge main, deploy, migrate live, activate providers/billing, send messages, buy resources or delete history. Keep all new financial writers/default-off gates under the existing rules. GitHub may run the isolated quality workflow for a codex branch; that is not a service deployment.

Keep raw browser sessions, cookies, customer files, credentials and private diagnostic archives outside public Git history. The original requirement documents are preserved byte-for-byte, including their owner attribution and access-controlled personal file references; they do not contain mailbox credentials.

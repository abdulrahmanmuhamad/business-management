# Hourly off-site backup (Backblaze B2)

Owner decision, 23 Dec 2026. It is off until the owner runs the setup once. Nothing here deletes an existing backup.

## How it works

1. **Capture** (operations container, no internet): one database snapshot, the settings, and every photo or document that
   is not off-site yet. Everything is encrypted with the existing `age` key. The site is not paused.
2. **Publish** (server): uploads each file once, reads it back and compares it, then uploads the set, and marks it
   complete last. A run that is interrupted is never marked complete; the next hour continues it.
3. **Check** (GitHub, hourly): fails when the newest complete backup is more than 3 hours old. It uses a key that can only
   list names, and it also notices when the whole server is down.

| Kept | For |
|---|---|
| Photos and documents | Always (stored once each, no clean-up rule covers them) |
| Hourly sets | 31 days |
| First set of each week | 62 days |
| First set of each month | 400 days |

Backblaze removes old sets with its own rules. Every upload is also locked for 30 days (governance lock), and the
server's key has no right to delete, so someone who takes over the server cannot destroy the backups. The account
owner's master key can still remove everything: protect that account with two-factor sign-in.

Customer exports are left out: they are copies made from the same records and photos.

Limits: a single photo or document up to 50 MB, a compressed database up to 256 MB (it was well under that on 23 Dec 2026). Above a
limit the backup fails with a clear message instead of leaving something out.

## Before setup: save the recovery key

The backups can only be opened with the `age` identity. A copy is on the server (`/opt/laila26/secrets/backup-age-identity`),
which is no help if the server is lost. In the server console (never in a chat, ticket or screenshot):

    sudo cat /opt/laila26/secrets/backup-age-identity

Copy all lines into a password manager, then type `clear`. Keep a second copy somewhere else, for example on paper in a safe.

## Setup, once, by the owner

1. Create the Backblaze account and switch on two-factor sign-in. In "Application Keys" make a new master key.
2. Deploy a release that contains this file.
3. In the server console:

       sudo bash /opt/laila26/releases/src/<running commit>/infra/staging/bin/setup-offsite-backup.sh

   It asks for the master key without showing it and does not save it. It creates the locked private bucket and three
   limited keys, shows what to save, installs the hourly timer and makes the first backup.
4. Save the shown recovery details next to the recovery key.
5. Add the five shown `OFFSITE_...` values as GitHub Actions secrets.
6. Test the alert: Actions > "Off-site backup check" > Run workflow with `0`. It must fail and an email must arrive.
   Run it again with `180`. It must pass. (For scheduled runs GitHub emails the person who last changed the schedule.
   Check that this is the owner; GitHub also pauses schedules in public repositories after 60 days without activity.)
7. Make a new master key in Backblaze, which cancels the one that was typed on the server.

If setup stops half way, it can leave an empty bucket and unused keys in Backblaze. Remove them there and run it again.

## See how it is doing

The `recovery-status` deploy step shows the newest complete backup, its age and its number of files. On the server:
`journalctl -u laila26-offsite-backup.service -n 20`.

## Restore

On a separate computer or temporary server with Node.js, `age` and this repository. Never test on the live server.

1. Make a private folder (`chmod 700`) and in it: the recovery key as `identity`, the public signature key as
   `signing.pub`, and `restore.json` (`chmod 600` all three):

       {"format":"bm-offsite-config-v1","endpoint":"...","region":"...","bucket":"...","prefix":"laila26",
        "publicSigningKeyFile":"/private/signing.pub","identityFile":"/private/identity","destinationRoot":"/private/restored"}

2. Set `BM_OFFSITE_KEY_ID` and `BM_OFFSITE_KEY` to the recovery (read only) key, then:

       node infra/staging/ops/run-offsite-backup.mjs list /private/restore.json
       node infra/staging/ops/run-offsite-backup.mjs restore /private/restore.json            # newest
       node infra/staging/ops/run-offsite-backup.mjs restore /private/restore.json <set id>   # an older one

   It checks the signature, decrypts, and compares every photo with the database's own fingerprint. Run it again to
   continue after an interruption.
3. Load `database.dump` with `pg_restore` into an empty PostgreSQL 18 database, then run
   `infra/staging/ops/reconcile-restored-evidence.mjs <restored>/evidence` against it (staging-deployment.md, "Backup").
4. Delete the private folder and the temporary server afterwards.

## Evidence and what is not proven

- `tests/recovery/offsite-backup.test.mjs`: a pretend S3 service over real HTTP. Covers uploads once, lost and damaged uploads,
  no internet, missing or changed photos, replaced and hidden objects, a wrong signature, late backups and key rights.
- `tests/recovery/offsite-backup-probe.mjs` (by hand, real PostgreSQL tools and `age`): 1,403 files and 281 tables were
  identical after losing the original. The first run sent 986 MB; the next one, with 3 new files, 7.6 MB.
- **Not proven yet:** the real Backblaze service, the first run on the server, the alert email, and a restore on a
  separate server. Old backups may only be removed after a week without failures and that restore, with the owner's
  approval of the exact list.

# Staging secrets manifest

No value belongs in Git, an image layer, a command argument, or an operator log.
The persistent runtime file is `/opt/laila26/secrets/staging.env`, owned by root
with mode `0600`. The temporary bootstrap file is separate and destroyed after
revocation. Generate random values locally with a CSPRNG (at least 32 random
bytes; base64url is acceptable).

| Name | Owner | Consumer | Generator / source | Rotation |
|---|---|---|---|---|
| `POSTGRES_PASSWORD` | infrastructure owner | PostgreSQL, role provisioner | 32-byte CSPRNG | maintenance window; change server login and file together |
| `POSTGRES_DATABASE` | database owner | PostgreSQL, health check, URL validation | reviewed database name (`laila26_staging`; isolated QA uses a `laila26_qa_` name) | immutable after initialization |
| `POSTGRES_ADMIN_DATABASE_URL` | infrastructure owner | one-shot role provisioner only | URL using the PostgreSQL admin password | rotate with admin password; never inject into web/worker |
| `MIGRATION_DATABASE_PASSWORD` / `MIGRATION_DATABASE_URL` | database owner | provisioner, migration job | distinct 32-byte CSPRNG and matching URL | rotate login, update URL, prove migration checksum query |
| `DATABASE_PASSWORD` / `DATABASE_URL` | application owner | provisioner, web | distinct 32-byte CSPRNG and matching URL | rotate login and web configuration, then replace web |
| `WORKER_DATABASE_PASSWORD` / `WORKER_DATABASE_URL` | worker owner | provisioner, worker | distinct 32-byte CSPRNG and matching URL | rotate login and worker configuration, then replace worker |
| `OBSERVABILITY_DATABASE_PASSWORD` / `OBSERVABILITY_DATABASE_URL` | database owner | provisioner, read-only migration status | distinct 32-byte CSPRNG and matching `bm_observer` URL | rotate login, update URL, prove SELECT-only migration status |
| `BETTER_AUTH_SECRET` | security owner | web; worker as `QUICKBOOKS_KEY_SECRET` | 32-byte CSPRNG encoded base64url | planned session/invitation invalidation window; also encrypts the QuickBooks app secret and company tokens (migration 172), so after a change the owner saves the Intuit keys again and each company is connected again |
| `RESEND_API_KEY` | mail owner | web | Resend restricted API key | create replacement, deploy, verify one login, revoke old key |
| `ANTHROPIC_API_KEY` (optional) | business owner | worker | Anthropic Console API key with a monthly spend limit; reads PNC receipts with Claude Haiku 5.5 | create replacement, update `staging.env`, redeploy worker, revoke old key; unset falls back to the local reader |
| `BACKUP_AGE_RECIPIENT` | recovery owner | backup job | public recipient from an offline-held age identity | dual-recipient transition, restore proof, then retire old identity |
| `BM_BOOTSTRAP_DATABASE_URL` | database owner | one-shot bootstrap only | temporary login with only `bm_bootstrap_executor` | revoke membership, terminate sessions, disable/drop login, delete file immediately |
| `BM_FIRST_OWNER_EMAIL` | deployment operator | one-shot first-owner enrollment only | exact normalized recipient input; never a verification assertion | delete with the one-time bootstrap file immediately after revocation |

`ACME_CONTACT_EMAIL`, public origins, RP ID, proxy CIDRs and the age recipient are
configuration rather than secret material but remain in the root-readable runtime
file. Project, hostname, ports, Caddyfile selection and storage paths live in the
separate non-secret deployment profile. Immutable image/config digests live only
in generated release records.

Genuine local PNC OCR also requires these non-secret entries in the runtime file:
`PNC_OCR_PYTHON=/usr/local/bin/python3.12` and
`PNC_OCR_PACKAGES=/opt/pnc-ocr/packages`. Compose forwards both existing names
to the worker; deployment/worker validation rejects missing or alternate paths.
They refer to immutable image contents, never host paths or evidence mounts.

# Version-pinned Spaces/S3 backup transport

The optional transport is implemented, held by default and not activated on any
provider account by this change. No bucket, key, policy or paid resource was
created and no real provider request was made during verification.

## Guarantees implemented

The source uses the existing nine-artifact signed/encrypted online set.
Three AWS-published SigV4 test vectors validate signing, reserved URI encoding
and canonical query ordering. Only HTTPS GET, HEAD and PUT are supported;
there is no DELETE, bucket creation, policy mutation or mutable latest pointer.
Redirects fail and credentials never enter URLs, command arguments or diagnostics.

Bucket versioning must already be enabled. Every uploaded object must return a
non-null version ID. Each transfer uses a fresh random directory; the provider's
undocumented conditional-write behavior is not assumed. Every ciphertext,
publication document and signature is read back by its exact version ID and
verified against the source's signed checksums/lengths. Only then is a completion
record uploaded last, version-pinned and read back itself. Interrupted uploads,
lost acknowledgements, wrong versions or bad bytes cannot produce a new accepted
point. Previously accepted object versions are never deleted.

The captured database boundary remains unchanged by copy, retry, discovery or
download. A slow/stale point fails the 900-second target. Repeated source polling
reuses its protected existing receipt without reuploading identical ciphertext
or pretending a new readback happened. The monitor continues aging the original
receipt; no folder/verification timestamp resets the recovery point.

Read-only recovery uses independent credentials. A retained completion pointer
binds key, object version, bytes and SHA-256. After source-host loss, paginated
completion listing plus HEAD pins a candidate version, whose signed metadata and
every artifact must authenticate before receiving a complete local set.
This proves ciphertext retrieval/integrity, not age decryption or a full-service
restore.

## Secure configuration and exact operator commands

Use an existing approved bucket and private regional endpoint. The private
mode-0600 JSON profile has format bm-versioned-s3-backup-v1 and these fields:

| Field | Requirement |
|---|---|
| provider | spaces or explicitly approved s3-compatible |
| endpoint | For Spaces: https://REGION.digitaloceanspaces.com, regional endpoint, no CDN |
| region, bucket, prefix | Explicit approved target and private backup prefix |
| source | Exact reviewed 40-character source SHA |
| publicSigningKeyFile | Independently pinned source signing public key |
| clockUncertaintyMs | Measured upper bound, 0–5000 ms |
| sourceRoot | Source publication directory, publish mode |
| receiptDirectory | Existing private mode-0700 directory for durable technical receipts |
| failureDomainEvidenceReference | Protected evidence that this provider is an independent recovery domain |
| destinationRoot | Existing private recovery directory, recover mode |
| recoveryPointerFile | Optional retained pointer receipt; otherwise provide an independently discovered completion key |

Install BM_S3_ACCESS_KEY_ID and BM_S3_SECRET_ACCESS_KEY directly in the protected
operator/service environment. BM_S3_BACKUP_ENABLED defaults false; set it true
only when the provider configuration and owner authorization are installed.
Use separate publisher and recovery credentials. Do not paste secrets or replace
them with production-looking examples in repository files.

Operator invocations, with the private profile path supplied:

    node infra/staging/ops/run-s3-backup.mjs publish /private/profile.json
    node infra/staging/ops/run-s3-backup.mjs list /private/recovery-profile.json
    node infra/staging/ops/run-s3-backup.mjs recover /private/recovery-profile.json

List supports an optional continuation token argument. Recovery without a retained
pointer additionally takes the completion key discovered through the read-only
list. The CLI checks receiver free space before downloading and preserves every
already accepted set. Source receipt files are mode 0600, fsynced and atomically
published. accepted-status.json can feed the technical monitor but is not evidence
of age decryption or working-service recovery.

The optional S3 service/timer definitions run once per minute, publishing only a
new captured point. Failure routes to the independent monitoring service.
Install them explicitly after approval; merely committing the units enables
nothing. A source capture every five minutes plus the bounded production/transfer
deadlines supplies a scheduling budget; real consecutive cycle measurements,
throughput, host load and missed-point alerts are mandatory before claiming RPO.

## Actual DigitalOcean permission limits

DigitalOcean currently offers per-bucket Read or Read/Write/Delete keys, rather
than write-only/no-delete publisher keys. Its per-bucket keys cannot coexist with
S3 bucket policies. Therefore a limited bucket writer still has provider-level
delete capability even though this adapter exposes no delete operation.
Do not label such a key write-only or claim resistance to source-key compromise.
The owner must approve a verified provider/account/permission design that meets
the required retention threat model; this is an external capability/decision
gate, not a missing software credential field.

Versioning is enabled through the provider API, not by this adapter. Provider
configuration, independent recovery key custody, access logging, retention
behavior and any deny-delete/object-lock guarantees require genuine verification.
The software neither changes those settings nor assumes their support.

## Evidence and remaining gates

The synthetic in-memory provider fixture exercises signed payload checks,
mandatory versioning, exact version readback, last-step completion, interrupted
transfers, corrupt bytes, substituted versions, repeated immutable copies,
source-host loss, independent retrieval and unchanged point age. All request
credentials are explicitly synthetic. No fixture result is a Spaces compatibility
claim.

Before release, observe actual consecutive cycles with active writers, a bounded
interrupted transfer, tamper/permission/clock/freshness alarms, independent
download/decryption and a separate-server working-service restore. Retain exact
completion/version receipts and elapsed time evidence. Synthetic object
permission probes must use disposable canaries; never attempt deletion of
customer history or a recoverable backup set.

Primary implementation references checked 8 December 2026:

- https://docs.digitalocean.com/reference/api/spaces/
- https://docs.digitalocean.com/products/spaces/how-to/enable-versioning/
- https://docs.digitalocean.com/products/spaces/how-to/manage-access/
- https://docs.aws.amazon.com/AmazonS3/latest/developerguide/sig-v4-header-based-auth.html

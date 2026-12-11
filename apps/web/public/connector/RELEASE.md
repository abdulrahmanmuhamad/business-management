# Offline signed connector release and service packages

This package adds operator-controlled release verification, staging, activation and compatible rollback. Automatic updates are absent. No code downloads or installs signing trust. Preparing a bundle does not pair a register, enable an integration or authorize a store rollout.

The accepted connector remains `bm-connector.mjs`1.1.0. Its CLI/state remain unchanged. `connector-release.mjs` is a separately reviewed bootstrap tool: an administrator installs it and its trusted public key outside the service account's writable state. An approved offline signing process owns the Ed25519 private key. No production key or trusted test key is bundled. Tests generate ephemeral synthetic keys only.

## Signed bundle contract

| Field | Required meaning |
|---|---|
| schema_version | 1; unknown schemas and properties fail closed |
| connector_version | Exact stable SemVer matching the artifact's exported VERSION |
| source_commit | Exact reviewed40-character source commit, supplied by the release operator |
| artifact | Exactly bm-connector.mjs, its SHA256 and exact byte length |
| state_format | 1 for existing device/acknowledgement state and authenticated BMS1 spool; other formats cannot activate |
| minimum_node_major | 24; package launchers additionally require the repository's exact24.21.0 runtime |
| rollback_floor | At least1.1.0 and at most the selected version; no rollback into the older unspooled connector |

`manifest.sig` is the raw64-byte Ed25519 signature over the canonical JSON bytes produced by `canonicalManifest`. Both source identity and compatibility metadata are signed. Verification checks the fixed operator-installed `trusted-release-key.pem`, signature, artifact hash/length and version. A package cannot nominate another executable or trust key. Symlinked input artifacts, malformed pointers and path traversal fail closed.

Example release-operator command, using keys kept outside the repository:

```text
node build-release.mjs /absolute/reviewed/bm-connector.mjs REVIEWED_SOURCE_SHA /approved/offline/ed25519-private.pem /absolute/new-signed-bundle
```

The output directory must be new. Review the actual artifact against the selected Git source before signing; a caller-supplied source SHA is provenance metadata, not an independent source checkout proof. Distribute the three bundle files through the approved artifact route. Bootstrap/tool updates and signing-key rotation require their own reviewed operator step; connector bundles cannot silently replace the verifier or its trust.

## Stage, activate and rollback

Installation and private state use separate canonical directories. The service account reads the installation and modifies only its private state. Staging copies the verified package into an immutable SHA256-named release directory and leaves `active.json` unchanged. Running services hold the installation's kernel lock. The updater also requires the connector's state lock, so an existing direct1.1 process prevents activation. No listener or lock is displaced by age.

```text
node connector-release.mjs verify /absolute/install /absolute/signed-bundle
node connector-release.mjs stage /absolute/install /absolute/signed-bundle
```

Record the printed artifact SHA256 and independently verify that it is the reviewed candidate. Stop the exact store connector service using the approved commissioning procedure. Confirm that in-flight source capture/delivery is retained; preserve device.json, seen.json, source trust and the entire encrypted spool. Then activate that exact staged identity:

```text
node connector-release.mjs activate /absolute/install ARTIFACT_SHA256 /absolute/private-state
```

Activation changes only the atomically flushed active pointer. Device tokens, encryption keys, pending captures, accepted fingerprints and source files are never changed, copied into the package or deleted. A partial staging directory or pointer temporary file is retained for diagnosis and never selected automatically. On Linux the tool flushes files and parent directories; Windows atomic replacement and power-loss durability still require actual-device validation.

Start the exact installed service through the approved operator procedure. The launcher verifies signature/artifact again on every startup. Observe a controlled synthetic/source-authorized period, device revocation, pending queue drain and a same-source close. An empty queue or heartbeat is not completeness certification. Keep the previous package and encrypted pending work.

For a failed candidate, stop the exact service and select only the recorded previous identity:

```text
node connector-release.mjs rollback /absolute/install PREVIOUS_ARTIFACT_SHA256 /absolute/private-state
```

The previous release must still verify, read the same state format, and meet the current rollback floor. If it cannot, use an independently validated compatible rollback build or forward repair. Do not restore an older seen.json/device key or delete pending spool records. This tool performs no state migration and refuses unexplained/incomplete spool evidence.

All service operations here require site authorization. These examples were not run against a store in this engineering ticket.

## Linux service package

`package-linux.sh` prepares a fresh offline installation, private state, verified initial release and a systemd unit. It requires an existing dedicated unprivileged service user, exact Node24.21.0, new separate roots and an explicitly supplied trusted public key. Before any mkdir, ownership, ACL or copy operation, the shared preflight resolves absent roots through their actual existing ancestors, including symlink/junction parents, and rejects equality or nesting. Windows compares canonical roots without case distinction. It refuses an existing installation/state instead of replacing it. It neither invokes systemctl nor starts the connector.

```text
sudo bash package-linux.sh /opt/bm-register /var/lib/bm-register /opt/node24.21.0/bin/node /approved/offline-bundle /approved/connector-ed25519-public.pem bmconnector
```

After reviewing the generated unit and obtaining store commissioning approval, the operator may register it through the normal host-management procedure. Pair under that same dedicated service account and private state directory. Keep installation/trust root-owned. The unit constrains writes to private state and uses normal graceful SIGTERM; it cannot initiate automatic updates.

The existing `install.sh` is the historical unsigned single-file installer. It is not the commercial signed-package route, and this ticket does not silently alter existing installations or their service commands. Existing-source migration to the verified launcher must be an explicit reviewed commissioning step.

## Windows service package

`package-windows.ps1` uses the official WinSW Windows service host. It does not mislabel a raw Node sc.exe entry or scheduled task as a service. Official release metadata was verified for **WinSW2.14.2 x64**; URL, size, SHA256 and configuration references are retained in `winsw-host.json`. The script checks that exact operator-supplied executable. No floating latest download or runtime `<download>` entry exists. It does not claim the host is Authenticode-signed merely from a GitHub hash.

Use an elevated Administrator Windows PowerShell5.1+ or PowerShell7 session on an authorized x64 host with exact Node24.21.0. Supply a fresh install/state pair, the offline signed bundle and an independently approved public key:

```powershell
.\package-windows.ps1 -InstallRoot 'C:\Program Files\BMConnector' -StateRoot 'C:\ProgramData\BMConnector' -NodeExe 'C:\Program Files\nodejs\node.exe' -BundleRoot 'C:\Approved\connector-bundle' -TrustedPublicKey 'C:\Approved\connector-ed25519-public.pem' -WinSwExe 'C:\Approved\WinSW-x64.exe'
```

The script creates an XML configuration beside the renamed WinSW executable, selects **LocalService**, grants that identity read-only installation access and modify access only to private state, sets **Manual** startup, and configures graceful console shutdown with a60-second bound. Default execution only prepares files. An explicitly requested `-RegisterService` invokes the actual WinSW `install` command and still does not start it. Package preparation and registration require administrator authority and refuses an existing service identity. Pairing and startup remain separate authorized steps.

Real Windows package/service registration, stop/restart, reboots, path quoting/ACLs, device behavior and power interruptions were not executed on Linux. A Windows test host and authorized installer account are concrete remaining acceptance dependencies. Linux shell syntax and cryptographic/filesystem tests cannot substitute for them.

## Remaining commissioning evidence

Synthetic tests cover valid/untrusted/tampered signatures and artifacts, unknown schema/paths, immutable staging, interruption remnants, service-lock fencing, explicit compatible rollback and preservation of real encrypted pending spool/key/receipt bytes. They do not establish genuine vendor compatibility, two installations per profile, source-retention guarantees, scan cost, signed production-key custody, actual Windows service behavior or power-loss durability. Those gates stay visible before supported/commercial claims.

Review corrections: the first package candidate compared Linux roots lexically, so disjoint spellings of one absent directory could cause privileged setup before the later activation check refused it. Canonical read-only preflight now runs before installer mutations on both platforms. Synthetic alias/symlink-parent regressions assert no created target or ownership/mode changes. Manifest source_commit and artifact digest now require actual strings instead of accepting regex coercion. Real Windows path/ACL behavior remains unverified.

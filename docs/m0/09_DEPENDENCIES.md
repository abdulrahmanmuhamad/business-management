# Dependency baseline and provider boundary

D-01 / amended M0 baseline. Business direction is accepted; BM-005 is not started or authorized. Exact direct/required-peer package metadata and container manifests were read from public registries during M0. [dependency-pins.json](dependency-pins.json) records versioned source URLs, package integrity, engines, peer ranges and image digests. This is a documentation pin proposal; no packages/images were installed, pulled, executed or integrated. Metadata compatibility is an inference, not a successful build.

The architecture pack asks to freeze exact lockfile/image pins in M0 while the task restricts writes to specification files. M0 freezes exact proposed package versions and image digests here. A real transitive `pnpm-lock.yaml` cannot honestly be claimed without a runnable dependency resolution: resolution and clean-install proof are BM-005 deliverables, recorded as B-07; this does not require selecting production providers before BM-005. No guessed lockfile, moving `latest` dependency or placeholder image digest is authorized for M1 scripts.

| Layer | Exact proposed pin |
|---|---|
| Runtime | Node.js 24.21.0 LTS, pnpm 12.3.4 |
| Web | next / eslint-config-next 16.3.4; react / react-dom 19.3.0 |
| TypeScript/lint | typescript 6.0.3; eslint 10.10.0; typescript-eslint 8.70.0 |
| Styling | tailwindcss / @tailwindcss/postcss 4.3.3; postcss 8.5.28 |
| Identity | better-auth / @better-auth/passkey / @better-auth/core 1.7.4; @better-auth/utils 0.4.2; better-call 1.4.0; @better-fetch/fetch 1.3.1; nanostores 1.5.3 |
| Data/queue/contracts | kysely 0.29.5; pg 8.23.0; pg-boss 12.31.0; zod 4.6.2 |
| Testing | vitest 5.0.0; vite 8.3.0; @playwright/test 1.63.0 |
| Type declarations | @types/node 24.13.4; @types/react / @types/react-dom 19.3.0; @types/pg 8.23.1 |
| Database | PostgreSQL 18.6; local image postgres:18.6-bookworm, manifest/platform digest in dependency-pins.json |
| App base image | node:24.21.0-bookworm-slim, manifest/platform digest in dependency-pins.json; proposed Linux amd64 deployment platform |

Node 24 is an LTS line according to the [official release list](https://nodejs.org/en/about/previous-releases), and PostgreSQL 18.6 is a supported version in the [official version table](https://www.postgresql.org/support/versioning/). These sources do not confirm managed-host support for this project's selected service plans. Supabase/Render/R2 remain hosting proposals; confirm exact supported versions before provisioning, and revisit pins through Lead if needed.

The observed TypeScript latest was 7.0.2, but [typescript-eslint 8.70.0 metadata](https://registry.npmjs.org/typescript-eslint/8.70.0) declares TypeScript >=4.8.4 and <6.1.0. The proposal therefore selects verified 6.0.3. The passkey/core metadata requests @better-auth/utils 0.4.2, so the proposal pins that instead of the observed newer 0.5.0. Next/React, auth/Next and Node engine ranges appear compatible for the selected versions; all transitive peer dependencies and native binaries still require resolution/test. Do not weaken strict peer checks to bypass a real conflict.

BM-005 must resolve and review all transitive dependencies, pin packageManager and runtime, record integrity and immutable image digests, define intended local/staging/production version parity (verify actual deployments only once those environments exist), produce a reproducible lockfile, then install with `--frozen-lockfile` in a clean checkout and run foundation tests/build. Any additional direct package (S3 SDK, email/push, OCR, PDF/Excel rendering, OpenAPI generator, browser tooling) needs a versioned Lead-reviewed addition before implementation. P1 parser/provider choices depend on actual samples. Private local storage may use a local filesystem adapter initially, with S3 compatibility verified before claiming the production object adapter.

This M0 check is neither a vulnerability audit nor an assurance about deployed behavior. It establishes what exact metadata was observed and avoids an invented supported-version claim. Existing optional Codex agent profiles/configuration were not copied, installed or executed.

Amendment: UUID/immutable identity, optimistic versions/idempotency, exact decimals and versioned contracts are accepted requirements; package compatibility is still unproven. The existing timestamped package/image metadata is preserved without claiming a new registry check during this amendment. No OCR, notification, storage, banking, mailbox, vendor or hosting account/credential is required to prove the BM-005 local foundation. Define provider-independent interfaces and local adapters; real targeted PNC extraction remains P1 and real samples/mappings gate its adapter acceptance. Production RPO <=15m/RTO <=4h is a target pending infrastructure and restore tests, not a dependency capability already delivered.

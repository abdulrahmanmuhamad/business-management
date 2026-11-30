# Dependency advisory dispositions — 30 Nov 2026 (post-#240 audit R10)

Scanner: `corepack pnpm audit --json` with the repository-pinned pnpm 12.3.4 (`packageManager`), on the lockfile of
`origin/main` at f39a3cc (before) and on this branch (after).

## Before: 11 advisory matches

| Installed | Severity | Advisory | Path (first) |
|---|---|---|---|
| ajv 8.17.1 | moderate | ajv has ReDoS when using `$data` option | `packages__contracts>ajv` |
| uuid 8.3.2 | moderate | uuid: Missing buffer bounds check in v3/v5/v6 when buf is provided | `apps__worker>exceljs>uuid` |
| vite 8.3.0 | moderate | launch-editor: escapeCmdArgs() omits % escaping on Windows | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| vite 8.3.0 | moderate | launch-editor: Editor CLI flag misinterpretation causing arbitrary command execution for some editors | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| vite 8.3.0 | high | launch-editor: `fs.existsSync()` existence check can be bypassed on Windows | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| vite 8.3.0 | low | Vite: Cross origin script execution through Vite custom middleware | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| vite 8.3.0 | moderate | Vite: Files outside `server.fs.allow` could be served when project paths match system paths on non-Windows machine | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| vite 8.3.0 | moderate | Vite: First 4 bytes of files outside of `server.fs` setting is exposed by `?vite-wasm-instance` | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker>vite` |
| @vitest/mocker 5.0.0 | moderate | Vitest: Code injection via unauthenticated manual mock registration | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker` |
| @vitest/mocker 5.0.0 | moderate | Vitest: Windows backslash traversal bypasses the @vitest/mocker redirect allowlist fix | `apps__web>@better-auth/passkey>better-auth>vitest>@vitest/mocker` |
| minimatch 10.2.6 | moderate | minimatch has potential denial of service via globparts amplification | `.>typescript-eslint>@typescript-eslint/parser>@typescript-eslint/typescript-estree>minimatch` |

## Changes

| Package | Before | After | How | Reachability |
|---|---|---|---|---|
| vite | 8.3.0 | 8.3.8 | root devDependency (same minor) | Dev/test tooling only (Vitest); the app is built by Next.js. The launch-editor and dev-server advisories need a running Vite dev server. |
| vitest / @vitest/mocker | 5.0.0 | 5.0.5 | root devDependency (same minor) | Test runner only; never in the app or worker runtime. |
| ajv | 8.17.1 | 8.20.0 | `packages/contracts` dependency + `'ajv@8'` override (swagger-parser's own Ajv 8) | Contract validation in CI and tests. `$data` is not enabled; fixed anyway. Ajv 6 (eslint) is outside the advisory range. |
| typescript-eslint, @typescript-eslint/parser, typescript-estree | 8.70.0 | 8.74.0 | root devDependency + overrides so eslint-config-next uses the same parser | Lint only. 8.74.0 depends on minimatch ^11.0.1, which removes minimatch 10.2.6. |

## After: 1 match, with a disposition

| Installed | Advisory | Disposition | Evidence |
|---|---|---|---|
| uuid 8.3.2 (exceljs 4.4.0, in web and worker) | Missing buffer bounds check in v3/v5/v6 when `buf` is provided | **Not applicable; kept.** | exceljs calls only `uuidv4()` with no arguments (`lib/xlsx/xform/sheet/cf-ext/cf-rule-ext-xform.js`, lines 43 and 77). The app and worker never import `uuid`; they use `node:crypto` `randomUUID`. v3/v5/v6 and the `buf` argument are never reached. exceljs 4.4.0 is the latest release and pins `uuid ^8.3.0`. A forced uuid 11 override would change a CommonJS dependency under exceljs without an upstream release, so it is not applied. |

Re-scan after the changes: `{"info":0,"low":0,"moderate":1,"high":0,"critical":0}` (the uuid match above).

## Checks run after the update

Listed in the PR: install, lint, typecheck, unit tests, contract validation, build, authentication (passkey/OTP) and export (Excel) integration tests.

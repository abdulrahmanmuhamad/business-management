# Dependency advisory review — 8 December 2026

Scope: production dependency tree of main `45f0a6a1` with the pinned pnpm
12.3.4 registry audit. The 30 November disposition remains historical. No audit
rule or severity threshold is suppressed by this change.

| Dependency / advisory | Before | After | Decision and inspected reachability |
|---|---|---|---|
| ExcelJS → unzipper, [GHSA-2756-j7rr-9464](https://github.com/advisories/GHSA-2756-j7rr-9464), high | 0.10.14 | 0.12.4 | Targeted `exceljs>unzipper` override to the published patched version. ExcelJS remains 4.4.0. Application/worker source generates workbooks with `xlsx.writeBuffer`; it does not call unzipper filesystem extraction. The vulnerable package is nevertheless removed from the production tree. Existing workbook round-trip tests validate the archive reader used by ExcelJS. |
| ExcelJS → uuid, [GHSA-w5hq-g745-h8pq](https://github.com/advisories/GHSA-w5hq-g745-h8pq), moderate | 8.3.2 | 8.3.2 | Retain the previously reviewed disposition: ExcelJS calls v4 without an external output buffer; the application uses `node:crypto.randomUUID`. The advisory concerns different UUID methods with caller-provided output buffers. No forced incompatible parent dependency upgrade. Reassess if UUID use changes. |
| ExcelJS → archiver/archiver-utils → glob, [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g), moderate | 7.2.3 | 7.2.3 | No application/worker calls to archive `.glob()` or `.directory()`. Workbooks append generated content rather than walking customer-controlled filesystem roots/ignore patterns. A forced glob 14 API beneath callback-based glob 7 consumers would be incompatible. This is an exposure disposition for current usage, not a claim that glob 7 is patched. Reassess before adding filesystem archive discovery. |

The production scanner changed from **1 high + 2 moderate** to **0 high + 2
moderate**, with zero critical matches in both scans. The override also removes
unzipper's legacy fstream/rimraf dependency branch. Package integrity, release
policy and frozen-lockfile checks remain enabled.

## Executed local checks

- `pnpm install --lockfile-only`, followed by `pnpm install --frozen-lockfile`:
  passed with exact Node 24.21.0 / pnpm 12.3.4. Runtime resolution confirms
  ExcelJS 4.4.0 uses unzipper 0.12.4.
- `pnpm audit --prod --json`: retained the two moderate advisories above, no
  high/critical match. Its advisory-result nonzero exit is recorded, not hidden.
- `pnpm lint`, `pnpm typecheck`: passed.
- `BM_LIFECYCLE_LOCK=<task-owned .local/unit-lifecycle.lock> pnpm test:unit`:
  **128 files, 1,295 tests passed**, including the actual workbook read/write
  round-trip and report export tests. The lock override accommodates the
  existing historical deployment fixture in this container; the separate OP
  hardening PR makes that fixture choose its own lock explicitly.
- `pnpm build`: all workspace builds passed.
- `git diff --check`: passed before commit.

Required full hosted PR and merged-candidate CI remain pending. This focused
dependency change is not evidence for customer onboarding, real equipment,
operational recovery, browser/device acceptance or production readiness.

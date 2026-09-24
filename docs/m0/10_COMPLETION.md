# M0 completion and validation record

Task: M0 / BM-001–BM-004, amended package 0.2.0-amended. Base branch `master`; base commit `f88a114aa75637fb84d751d58c6b64e17a3b808b`. The user approved M0 direction and supplied 14 authoritative amendment decisions, now recorded as accepted requirements/defaults in [05_DECISIONS.md](05_DECISIONS.md) and [11_AMENDMENT.md](11_AMENDMENT.md). Remaining technical proposals and genuine missing inputs are labeled separately. BM-005 has not started and is not authorized by this amendment.

Only documentation under docs/m0/ changed. No commit, merge, new branch/worktree, remote, application package, SQL migration, runtime implementation, service installation, deployment or external customer connection was performed. Two specialists reviewed read-only; Lead alone wrote files. The amendment stops at M0.

## Changed files

The amendment modified the existing 16 M0 documents and added 11_AMENDMENT.md. All 17 remain untracked additions relative to the original repository base; this distinction does not imply they were already committed.

| File (relative to docs/m0/) | Amendment content |
|---|---|
| README.md | Accepted amendment precedence, read order and explicit M0 stop boundary |
| 01_REQUIREMENTS.md | P1-01–21, INV-01–07, accepted defaults and preserved P2-A–E/EX-01–10 |
| 02_PERMISSIONS.md | Immutable employee/manager deadline, live/history separation, reviewed exceptions, scoped READ_ONLY/FULL and grant-derived support tenant |
| 03_ENTITY_MODEL.md | Initial employee-location/multiple-machine identities, exact time/pay, coverage snapshots, configurable retention; migration plan only |
| 04_CONTRACTS.md | Amended transport/resource/state/events and access semantics, personal ID discovery and PNC run retrieval |
| contracts/openapi.json | Revised and new documentation-only API operations |
| contracts/schemas.json | Employee-location/exception/multi-machine/support/retention DTOs, exact values and privacy variants |
| contracts/events.json | Updated PNC/pay payloads and added exception/support/machine events |
| contracts/examples.json | Synthetic positive/negative examples and all nine amendment scenario mappings |
| 05_DECISIONS.md | Accepted decisions distinguished from residual technical choices and real setup data |
| 06_TICKETS.md | Future BM-005–030 dependencies, ownership, checks and provider-independent foundation |
| 07_ACCEPTANCE.md | AT-01–32, MX-01–04 and AM-01–09; accepted recovery targets distinct from unperformed tests |
| 08_SCHEDULE_AND_BLOCKERS.md | Genuine evidence/site/provider/release gates and explicit BM-005 not-started gate |
| 09_DEPENDENCIES.md | Existing metadata baseline retained; production provider choice does not block local foundation |
| dependency-pins.json | Added amendment status only; original package/image metadata preserved, no new registry verification |
| 10_COMPLETION.md | This manifest, actual validation/review evidence and no-implementation confirmation |
| 11_AMENDMENT.md (new) | All 14 decisions, traceability, design assumptions, residual inputs and amendment report |

Original AGENTS.md, README.md, docs/01–07, references, prompts and templates remain unchanged.

## Initial M0 commands and observations (historical baseline)


Commands were run in `D:\business-management` using PowerShell unless otherwise stated. Python and Node inline document-generation/validation snippets used the bundled runtimes below; complete invocations and outputs are retained in this task's tool history. These snippets construct/check specifications only and were not saved as application scripts.

| Actual command/action | Result |
|---|---|
| `Get-Content -LiteralPath AGENTS.md`; `Get-Content -LiteralPath README.md` | Passed; read first. |
| `Get-Content -LiteralPath docs/01_SCOPE_AND_RULES.md` through separately executed 02_ARCHITECTURE, 03_MILESTONES, 04_AGENTS_AND_WORKFLOW, 05_ACCEPTANCE_TESTS, 06_DECISION_REGISTER in numerical order | Passed; canonical documents read in README order. |
| `rg --files docs`; `Get-Content -LiteralPath docs/07_SOURCES.md`; `Get-Content -LiteralPath prompts/00_START_M0.txt` | Passed; discovered two additional reference files; M0 task read. |
| `git status --short --branch`; `git rev-parse --show-toplevel`; `git log -1 --format="%H %s"`; `git worktree list` | Passed; existing clean master at recorded SHA, one existing worktree. |
| `rg --files --hidden -g '!\.git/**' -g 'AGENTS.md' -g '!node_modules/**'`; `Get-ChildItem -Force \| Select-Object Mode,Name` | Passed; root AGENTS only and planning files inventory. |
| `Get-Content -LiteralPath docs/reference/Business_Management_Implementation_Plan.md`; subsequent `Select-Object -Skip 260` and `Select-Object -Skip 130 -First 130` reads | Passed; full reference is combined planning pack; split reads recovered tool-output truncation. |
| Documents `SKILL.md` and `tasks/read_review.md` reads; `load_workspace_dependencies` | Passed; used authoritative bundled Python/Node paths; input DOCX was not edited/re-exported. |
| Inline Python ZipFile/lxml extraction of DOCX body/tables/header/footer and media inventory | First attempt failed with Windows cp1252 UnicodeEncodeError; rerun with UTF-8 stdout succeeded. Targeted paragraph 190–223 read recovered output truncation. No media embedded. No layout verification claimed. |
| Web opens of official Next.js, Better Auth, pg-boss, PostgreSQL RLS/versioning, Node releases, OpenAPI and JSON Schema documentation | Succeeded as read-only technical references; links in related specification sections. No external account accessed. |
| PowerShell `Invoke-RestMethod` public npm metadata discovery under sandbox | Network blocked by local socket permissions. Shell exited 0 despite nonterminating request errors; this is recorded as failed, not success. No usable pins from that attempt. |
| Same public metadata checks with `$ErrorActionPreference='Stop'` and approved network escalation; subsequent Node release/npm peer/tag/image metadata reads | Passed. Downloaded metadata only, no package/container execution. Found TS 7.0.2 incompatible with selected lint peer range and chose verified TS 6.0.3; matched required auth peer version. |
| Version-specific npm and Docker Hub metadata capture to dependency-pins.json | Passed: 29 package pins, 2 image manifests. No secrets/customer files sent. |
| `apply_patch` additions/updates under docs/m0/; inline Python standard-library JSON specification construction | Passed; schemas/API/events/examples generated as documents. First builder emitted Python invalid-escape SyntaxWarning for literal regex notation; emitted JSON patterns were retained and checked. No runtime application created. |
| Bundled Python `importlib.util.find_spec` for jsonschema, openapi_spec_validator, referencing; bundled Node resolution for ajv/dist/2020, ajv-formats, swagger-parser, semver; `rg --files` fallback search for validators | General schema/OpenAPI validators unavailable. semver available. No installation performed to work around documentation-only scope. |
| Inline structural/reference/inventory/link/digest validation | First run failed because a literal-ID presence check did not recognize grouped labels such as AT-01,02. Expanded labels in acceptance documentation for explicit traceability; final result recorded below. No application test was weakened. |
| Bundled Node + semver check of selected Node engines and selected peer ranges | Passed: 43 checks. This checks only selected declared ranges, not all transitive dependencies or runtime integration. |
| `git diff --check`; `git status --short` | Initial check passed for tracked files; docs/m0/ appeared untracked. A separate whitespace/link/structure scan must cover the new files; final result below. |
| Reviewer read-only `Get-Content`/`ConvertFrom-Json`/`rg` inspections | Completed. Acceptance reviewer initially used unsupported PowerShell brace-list shorthand for four files; it failed parsing, then explicit file paths succeeded. Neither reviewer ran application tests or edited files. |

Bundled Python: `C:\Users\abdul\.cache\codex-runtimes\codex-primary-runtime\dependencies\python\python.exe`. Bundled Node: `C:\Users\abdul\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe`. These inspection runtimes are not a claim that the proposed application pins are installed.

## Amendment commands and observations

Exact invocations and output are retained in this task's tool history. All inline Python construction/checking concerned documents only; none was saved as an application script.

| Actual command/action | Result |
|---|---|
| `Get-Content -LiteralPath AGENTS.md -Raw -Encoding UTF8`; equivalent README, authoritative pasted-text attachment, canonical scope and affected M0 files; `rg` inventories/contradiction searches; `git status --short` | Passed; read approved decisions and inspected documentation-only workspace state. Output truncation recovered by narrower reads. |
| `apply_patch` and bundled Python inline Path/json amendments | Passed overall. One early bulk Markdown edit stopped on Windows cp1252 UnicodeDecodeError after earlier files were written; continuation used explicit UTF-8 and completed affected files. No original source or application files edited. |
| Two specialist read-only inspections | Core 14 decisions aligned. Found personal relationship-ID discovery, selectable/exact PNC reads, support tenant derivation, wrong AM requirement references, residual proposed recovery wording and exact earning divisor-name mismatch. Lead corrected each; final confirmation below. |
| Initial invocation extracting embedded Python with first closing-fence split | Failed: SyntaxError because the checker itself contains a Markdown fence regex. Corrected extraction uses the marked block and last closing fence; the checker was not weakened. |
| Corrected targeted example/document checker | Initially failed the new machine example's date-only active_from; fixed fixtures to explicit RFC3339 instants. Subsequent runs passed all examples; no acceptance expectation was relaxed. |
| Extended reproducible document checker below | Final output is recorded in the next section. Checks local structure/selected schema keywords/event bindings/examples, traceability and independent arithmetic/boundary oracles only. |
| `git diff --check`; `git diff --exit-code -- AGENTS.md README.md docs/01_SCOPE_AND_RULES.md docs/02_ARCHITECTURE.md docs/03_MILESTONES.md docs/04_AGENTS_AND_WORKFLOW.md docs/05_ACCEPTANCE_TESTS.md docs/06_DECISION_REGISTER.md docs/07_SOURCES.md docs/reference prompts templates`; `git status --short --branch` | Final outcomes recorded below; new-file checks are performed separately because Git diff alone omits untracked files. |

## Amended final validation

**PASS — amended M0 documentation checks complete.** The extended reproducible check passed: 5 JSON files, 2,230 resolved references, 104 paths/115 unique operations, 174 schemas, 17 event bindings, 80 targeted positive/negative examples, all 21 P1/32 AT/30 BM/9 AM IDs and P2/EX IDs, 27 local Markdown links, 17 documentation files, whitespace/image-digest formats, exact formula and amendment/DST boundary oracles. These are document/oracle checks, not application behavior tests.

Both read-only specialists verified all their reported findings resolved and identified no further review blockers. Git whitespace/source-preservation checks passed; final status remains `## master` and `?? docs/m0/`. The repository inventory outside docs/m0 contains only the original planning material: no application packages, SQL migrations or runtime implementation. M0 amendment is complete; stop before BM-005.

Full OpenAPI/JSON Schema standards validation is unavailable in this environment and was not installed. The bounded checker evaluates only the listed shapes/keywords, local references and example expectations; it is not complete standards conformance, an authorization engine or application acceptance. The original 43 selected engine/peer-range checks remain historical metadata evidence; no new registry or runtime compatibility claim is made. BM-005 later adds pinned full standards validation, contract generation/drift checking and actual lockfile/clean local build/database proof.

Application lint/type/unit/integration/e2e/build, real local database, browser/screenshots, genuine OCR/provider samples, 100-user load and backup/restore: **not run; outside this documentation-only milestone**. The application and future pnpm scripts do not exist. AM-01–09 are specified scenarios, not executed application coverage. RPO <=15m/RTO <=4h are accepted engineering targets awaiting measured proof.

## Configuration, risks, rollback and next task

All P1-01–21 and INV-01–07 remain specification-covered. P2-A–E and EX-01–10 remain preserved, including accounting/ledger/opening balances, loans/transfers, advanced settlement, fuel valuation/margins, bank reconciliation and source-conflict priority. M1 must not silently decide those rules. Liquid Cash's P2 accounting destination remains deferred.

Actual names/LLCs, machine mappings/report samples, schedules/rates/paydays, authorized integration access and measured release evidence remain missing at their respective future gates. Monetary half-minor-unit tie handling is now accepted in D-39 as `half_away_from_zero_v1`; no time-rounding or per-segment rounding default is introduced. Local BM-005 provider-independent work does not require production-provider choices. Technical design assumptions are explicit in 11_AMENDMENT; no owner data or live source support is invented.

Schema/API/events are amended designs only: no deployed database/API/consumer changed, no migration/environment secret needs applying, and no compatibility migration was executed. Rollback affects only M0 documentation; original planning sources and business data are untouched. There is no merge or production release.

Proposed dependency sequence: separate user instruction and reviewed M0 handoff → BM-005 local Foundation; then BM-006 environment/CI, BM-007 identity and BM-008 evidence/queue with their Foundation handoffs. BM-005 remains **NOT STARTED**. Stop after this amended M0 package.

## Reproducible document check

Run from the repository root with bundled Python. To reproduce, read this file as UTF-8, isolate M0_CHECK_BEGIN through M0_CHECK_END, take content after the opening python fence and before the last closing fence, then exec(compile(code, 'M0 documented check', 'exec')). No files are written. This is a bounded documentation check, not a full standards validator or application test.

<!-- M0_CHECK_BEGIN -->
```python
import json, re, datetime, uuid
from decimal import Decimal
from fractions import Fraction
from pathlib import Path
from zoneinfo import ZoneInfo

root = Path('docs/m0').resolve()
documents = {p: json.loads(p.read_text(encoding='utf-8-sig'))
             for p in root.rglob('*.json')}
references = 0

def walk(value, source):
    global references
    if isinstance(value, dict):
        if '$ref' in value:
            filename, _, pointer = value['$ref'].partition('#')
            target = (source.parent / filename).resolve() if filename else source
            result = documents[target]
            for part in pointer.lstrip('/').split('/') if pointer else []:
                result = result[part.replace('~1', '/').replace('~0', '~')]
            references += 1
        for item in value.values():
            walk(item, source)
    elif isinstance(value, list):
        for item in value:
            walk(item, source)

for filename, document in documents.items():
    walk(document, filename)
api = documents[root / 'contracts/openapi.json']
operations = []
for path, methods in api['paths'].items():
    for method, operation in methods.items():
        assert method in ('get', 'post', 'put', 'patch')
        operations.append(operation['operationId'])
        parameters = operation['parameters']
        expected = set(re.findall(r'{([^}]+)}', path))
        actual = {p['name'] for p in parameters if p['in'] == 'path'}
        assert expected == actual, path
        assert all(p.get('required') for p in parameters if p['in'] == 'path')
        assert any(code in operation['responses'] for code in ('200', '201', '202'))
        if method != 'get':
            assert any(p['name'] == 'Idempotency-Key' and p['required']
                       for p in parameters)
assert len(operations) == len(set(operations))

definitions = documents[root / 'contracts/schemas.json']['$defs']
def accepts(value, schema):
    if '$ref' in schema:
        if not accepts(value, definitions[schema['$ref'].split('/')[-1]]):
            return False
        schema = {k: v for k, v in schema.items() if k != '$ref'}
    if 'const' in schema and value != schema['const']:
        return False
    if 'enum' in schema and value not in schema['enum']:
        return False
    if 'allOf' in schema and not all(accepts(value, s) for s in schema['allOf']):
        return False
    if 'anyOf' in schema and not any(accepts(value, s) for s in schema['anyOf']):
        return False
    if 'oneOf' in schema and sum(accepts(value, s) for s in schema['oneOf']) != 1:
        return False
    if 'not' in schema and accepts(value, schema['not']):
        return False
    if 'if' in schema:
        branch = 'then' if accepts(value, schema['if']) else 'else'
        if not accepts(value, schema.get(branch, {})):
            return False
    kinds = {'object': isinstance(value, dict), 'array': isinstance(value, list),
             'string': isinstance(value, str), 'null': value is None,
             'boolean': isinstance(value, bool),
             'integer': isinstance(value, int) and not isinstance(value, bool),
             'number': isinstance(value, (int, float)) and not isinstance(value, bool)}
    if 'type' in schema and not kinds[schema['type']]:
        return False
    if isinstance(value, dict):
        if any(k not in value for k in schema.get('required', [])):
            return False
        properties = schema.get('properties', {})
        if schema.get('additionalProperties') is False and any(k not in properties for k in value):
            return False
        if not all(accepts(value[k], s) for k, s in properties.items() if k in value):
            return False
    if isinstance(value, list):
        if len(value) < schema.get('minItems', 0) or len(value) > schema.get('maxItems', float('inf')):
            return False
        if schema.get('uniqueItems') and len({json.dumps(v, sort_keys=True) for v in value}) != len(value):
            return False
        if 'items' in schema and not all(accepts(v, schema['items']) for v in value):
            return False
    if isinstance(value, str):
        if len(value) < schema.get('minLength', 0) or len(value) > schema.get('maxLength', float('inf')):
            return False
        if 'pattern' in schema and re.search(schema['pattern'], value) is None:
            return False
        try:
            if schema.get('format') == 'uuid':
                uuid.UUID(value)
            if schema.get('format') == 'date':
                datetime.date.fromisoformat(value)
            if schema.get('format') == 'date-time':
                instant = datetime.datetime.fromisoformat(value.replace('Z', '+00:00'))
                if instant.utcoffset() is None:
                    return False
        except (ValueError, TypeError):
            return False
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        if value < schema.get('minimum', -float('inf')) or value > schema.get('maximum', float('inf')):
            return False
    return True

cases = documents[root / 'contracts/examples.json']['cases']
for case in cases:
    assert accepts(case['value'], definitions[case['schema']]) == case['valid'], case['name']
for filename, prefix, count, width in [('01_REQUIREMENTS.md', 'P1-', 21, 2),
                                      ('07_ACCEPTANCE.md', 'AT-', 32, 2),
                                      ('06_TICKETS.md', 'BM-', 30, 3)]:
    text = (root / filename).read_text(encoding='utf-8')
    assert all(prefix + str(i).zfill(width) in text for i in range(1, count + 1))
links = 0
for filename in root.rglob('*.md'):
    text = filename.read_text(encoding='utf-8')
    # Strip fenced code before finding Markdown links.
    text = re.sub(r'```.*?```', '', text, flags=re.S)
    for link in re.findall(r'\]\(([^)]+)\)', text):
        if '://' not in link and not link.startswith('#'):
            assert (filename.parent / link.split('#')[0]).exists(), (filename, link)
            links += 1
for filename in root.rglob('*'):
    if filename.is_file():
        assert all(line == line.rstrip() for line in filename.read_text(encoding='utf-8-sig').splitlines()), filename
for image in documents[root / 'dependency-pins.json']['images']:
    assert re.fullmatch(r'sha256:[0-9a-f]{64}', image['digest'])
    assert re.fullmatch(r'sha256:[0-9a-f]{64}', image['platform_digest'])

assert sum(map(Decimal, ['900', '500', '750', '200'])) == Decimal('2350')
assert Decimal('2550') - Decimal('2600') == Decimal('-50')
expected_fuel = Decimal('8500') + Decimal('3000') + Decimal('2000') - Decimal('4200')
assert expected_fuel == Decimal('9300') and Decimal('9250') - expected_fuel == Decimal('-50')
assert [Decimal(a) - Decimal(b) for a, b in [('1420', '1400'), ('570', '580'), ('880', '900')]] == [Decimal('20'), Decimal('-10'), Decimal('-20')]
zone = ZoneInfo('America/New_York')
for start, end, hours in [('2026-03-07T22:00', '2026-03-08T22:00', 23),
                          ('2026-10-31T22:00', '2026-11-01T22:00', 25)]:
    a = datetime.datetime.fromisoformat(start).replace(tzinfo=zone).astimezone(datetime.timezone.utc)
    b = datetime.datetime.fromisoformat(end).replace(tzinfo=zone).astimezone(datetime.timezone.utc)
    assert (b - a).total_seconds() == hours * 3600

# Amendment document invariants and independent exact oracles, not runtime tests.
assert set(api['components']['schemas']) == set(definitions)
catalog = documents[root / 'contracts/events.json']['events']
assert len({e['type'] for e in catalog}) == len(catalog)
assert {e['schema'].split('/')[-1] for e in catalog} == {e['$ref'].split('/')[-1] for e in definitions['OutboxEvent']['oneOf']}
for event in catalog:
    envelope = definitions[event['schema'].split('/')[-1]]
    assert envelope['properties']['type']['const'] == event['type']
    assert envelope['properties']['payload']['$ref'].split('/')[-1] == event['payload_schema'].split('/')[-1]
assert len({c['name'] for c in cases}) == len(cases)
acceptance_text = (root / '07_ACCEPTANCE.md').read_text(encoding='utf-8')
scenario_index = documents[root / 'contracts/examples.json']['scenario_index']
expected_mappings = {'AM-01': 'P1-03,05', 'AM-02': 'P1-05,09', 'AM-03': 'P1-15',
                     'AM-04': 'P1-11', 'AM-05': 'P1-11', 'AM-06': 'P1-11',
                     'AM-07': 'P1-19', 'AM-08': 'P1-15', 'AM-09': 'P1-08'}
for scenario, mapping in expected_mappings.items():
    assert scenario in scenario_index and scenario + ' / ' + mapping in acceptance_text
requirements_text = (root / '01_REQUIREMENTS.md').read_text(encoding='utf-8')
assert all('P2-' + x in requirements_text for x in 'ABCDE')
assert all('EX-' + str(i).zfill(2) in requirements_text for i in range(1, 11))
assert len([p for p in root.rglob('*') if p.is_file()]) == 17
instant = lambda text: datetime.datetime.fromisoformat(text.replace('Z', '+00:00'))
start = instant('2026-09-10T06:00:00-04:00') - datetime.timedelta(minutes=30)
end = instant('2026-09-10T18:00:00-04:00') + datetime.timedelta(minutes=60)
for value, expected in [('2026-09-10T05:29:59.999-04:00', False), ('2026-09-10T05:30:00-04:00', True), ('2026-09-10T18:59:59.999-04:00', True), ('2026-09-10T19:00:00-04:00', False)]:
    assert (start <= instant(value) < end) == expected
created = instant('2026-09-10T21:00:00Z')
deadline = created + datetime.timedelta(hours=36)
assert deadline == instant('2026-09-12T09:00:00Z')
assert created + datetime.timedelta(hours=35, minutes=59) < deadline
assert not deadline < deadline  # Exact end is outside a half-open permission interval.
for cutoff in ['22:00', '21:30']:
    start = instant('2026-09-10T' + cutoff + ':00-04:00')
    end = instant('2026-09-11T' + cutoff + ':00-04:00')
    next_end = instant('2026-09-12T' + cutoff + ':00-04:00')
    assert start <= start < end and not start <= end < end and end <= end < next_end
assert [int(x) - 260000 for x in ['260000', '259999', '260001']] == [0, -1, 1]
assert sum([5000, -5000]) == 0 and not all(x == 0 for x in [5000, -5000])
grant_start = instant('2026-09-10T14:00:00Z'); grant_end = instant('2026-09-10T15:00:00Z')
assert grant_start <= grant_start < grant_end and not grant_start <= grant_end < grant_end
assert divmod(3630, 60) == (60, 30)
assert Fraction(18 * 3630, 3600) == Fraction(1815, 100)
assert Fraction(22 * 3630, 3600) == Fraction(1331, 60)
# Non-tie example rounds uniquely to 22.18; does not select a half-unit tie rule.
assert Fraction(22175, 1000) < Fraction(1331, 60) < Fraction(22185, 1000)
print(f'PASS: {len(documents)} JSON files, {references} refs, {len(api["paths"])} paths, {len(operations)} unique operations, {len(definitions)} schemas, {len(catalog)} event bindings, {len(cases)} targeted examples, 21 P1/32 AT/30 BM/9 AM IDs, all P2/EX IDs, {links} links, 17 documentation files, whitespace/digests, exact formulas and amendment/DST boundary oracles. No application or full standards validation.')
```
<!-- M0_CHECK_END -->

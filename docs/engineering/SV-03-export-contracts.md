# Customer export API contract and query discovery

The complete customer export has four served operations at three paths. The
accepted request is closed to the expected selected business and format version1;
its idempotency key has the same bounds as the canonical command. The public
receipt distinguishes queued/preparing, prepared, checksum-verified ready and
unavailable states. Its two public schemas expose no originating session,
worker capability, private artifact token or storage key. The download is private
gzip; acceptance alone does not mean that an archive exists.

Contract generation initially failed on the list handler's aliased query object.
The query reader now follows constant aliases of URL search parameters built
from Request.url; it does not classify an aliased external-provider URL or a
mutable/reassigned query object as incoming fields. This also documents query
parameters previously omitted from41 existing operations. Their bodies,
responses, authorization declarations, path/header parameters and operation
identities are unchanged. Route-specific constraints continue to come from the
reviewed parameter/request rules and canonical server validation.

The export handler's private session helper uses the existing
`authenticatedContext` convention so generation retains its actual required
session guard. This is a mechanical private rename; the credential, origin,
protected-owner and current database checks are unchanged. The stale M0
"no application endpoint" description is replaced with current API metadata;
the public contract version is unchanged.

`customer-export-contract-delta.json` pins the exact before/after semantics of
those41 parameter-only updates, the four new operations, two schemas and metadata.
The history test verifies the structure, then restores the exact preceding
contract before applying all older baseline guards. No arbitrary operation or
schema is ignored. Canonical/generated JSON remain byte-identical.

Validation on this slice includes the complete contract validator:421 served
operations and four routes outside/api/v1 classified,19 event bindings,208 schema
examples and59 semantic examples. Sixteen focused cases across three files passed, including the query-origin,
shared-method fixtures and strict historical guards. GET-only reads in shared handlers are excluded from their POST/PUT
contracts. Review caught and removed the two false write-method query entries
before publication. Actual handler responses also pass the recording validator,
including401 for all four protected operations,202 acceptance with its actual
fixed request, queued list/detail, not-prepared409 and unsupported-format422.
The accepted receipt excludes the synthetic private fields used by the fixture.
Expanded test typechecking includes the existing core form and clock coverage
cases after building their actual database dependency.

Initial query discovery, one type-only import and a fresh-worktree missing
compiled dependency produced failed checks; they were corrected and retained in
the private validation logs without removing assertions. Full hosted/default
build, actual Next.js download transfer, merged-candidate CI and staging remain
required. The reviewed lease-only archive-transfer follow-up is now composed. Its only
contract changes are explicit499 refusals on the two heavy GET operations; the
same two public schemas remain. Non-ready detail replies use the existing public
receipt projection, and the mapper is called explicitly from each handler.
Both canceled handlers produced actual499 responses validated by the recording
validator without acquiring a slot, opening an artifact or charging again. The
composed focused gate passed47 cases across six files using the repository unit
configuration, followed by lint, expanded repair-test typechecking, complete
contract validation and diff check. A preliminary invocation without that unit
configuration could not resolve the root integration import and is not counted
as a pass. Lifecycle,
billing, storage/API/OCR budgets, bounded snapshot materialization and measured
capacity remain separate requirements.

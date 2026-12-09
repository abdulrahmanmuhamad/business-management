# Fresh authentication during streamed exports

Hosted run48186906059 failed12 export browser cases. Responses ended with
`lease_lost` near their first chunk, including one at105milliseconds, rather
than after a lease expiry. The business report, POS and fuel callbacks called
Next's `headers()` after returning their streaming response. That request store
can already be closed; the ordinary failure path then correctly refused access
but interrupted an otherwise authorized download.

The callbacks now pass their original server `Request.headers` to
`authenticatedContext`. The optional argument changes only where credentials
are read. Every callback still asks Better Auth for the current session and
resolves current policy, checks the same session/customer/support selection and
re-runs its canonical source-specific read or permission checks. No accepted
policy is captured as a substitute for revalidation. Default server renders
continue using Next's request headers. Browser origin/CSRF rules and export
lease fences are unchanged.

Four focused unit cases exercise credential forwarding without an active Next
request store, a new current check for each call, ordinary logout, policy refusal
and the existing server-render path. The first unit attempt exposed an incorrect
test mock module path for the workspace's Next installation; the corrected
explicit module mock passes4/4. This unit fixture alone is not Next lifecycle
proof. A fresh application build and existing real browser/HTTP report, POS and
fuel download cases are required before freezing this repair.

Scoped ESLint, the explicit test TypeScript project, web TypeScript and diff
checks passed. The first build was interrupted130 after it overlapped the last
type process; the subsequent serial default Turbopack build completed the five
package builds but was killed137 during Next compilation on this constrained
host. Neither is counted as a passing build.

A supported pinned-Next webpack build is being used for local runtime diagnosis
with one Next worker (`CIRCLE_NODE_TOTAL=2`), `RAYON_NUM_THREADS=1` and a1024MiB
Node heap ceiling. This differs from the required default Turbopack release
build. Real HTTP evidence remains pending with this source-review commit; the
reviewed candidate must still pass hosted full `pnpm check` using its normal
compiler before merge. No test assertion, timeout or retry setting is weakened.

The repair is a code-only change on the reviewed shared-export dependencies.
Migration255 is a separately reviewed prerequisite for normal notification
concurrency; it is not part of this authentication change. Rollback retains
every export receipt and financial record. Hosted CI and staging verification
remain separate release gates.

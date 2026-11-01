# Local release validation entrypoints

These commands have no default environment or credentials. Keep the reviewed
harness, its preparation receipts and preserved attempts in this worktree's
ignored `.local` directory. Never supply a production workload to the load tool.

```text
pnpm test:load --harness .local/<fresh-attempt>/supervisor.mjs --sha256 <reviewed-supervisor-sha256>
pnpm test:load --mode verify-retained --run-directory .local/<completed-attempt> --sha256 <reviewed-verified-load-result-sha256>
pnpm test:restore --mode verify-retained --evidence-index .local/<packet>/original-evidence-index.json --sha256 <reviewed-index-sha256>
```

The load entrypoint requires a fresh prepared synthetic namespace, capture-only
mail, disabled external notifications, 100 actors, two tenants, seven locations,
and the pinned canonical driver equivalence receipt. The reviewed supervisor
retains the canonical schedule, workload, thresholds and resource safety guards.
The wrapper adds no retry, timeout, workload or threshold override. Review and pin
the supervisor and preparation before invocation; a hash pins reviewed bytes and
does not itself establish that a harness is correct. Existing partial or complete
attempts must remain intact; prepare another namespace instead of resuming them.
Process completion alone is insufficient: failed API/mobile acceptance must return
a nonzero exit even when the supervisor exits zero. The explicit retained-load
mode additionally checks the full export/OCR/financial verdict and post-load
verification. It classifies an already executed workload without new requests.
The fresh-run supervisor must produce those full verification receipts before
exiting; missing post-load proof also fails the entrypoint.

The restore entrypoint's explicit `verify-retained` mode rehashes the indexed
original artifacts and checks the retained actual restore, upgrade and protected
owner-access receipts. It does **not** decrypt data, execute a new restore, prove
ongoing RPO, or establish full-service RTO. This mode is appropriate only when the
required original evidence exists and its source/configuration applicability has
been reviewed. A missing or inapplicable recovery proof still requires the
approved Foundation secured recovery procedure, with its own measured clocks,
preservation and access results. Never substitute this verifier for that drill.

Record the exact Git candidate, application image/source identities, command,
configuration and result beside the closure packet. A wrapper-only commit does
not relabel earlier images or turn a composed gate into an exact-candidate gate.

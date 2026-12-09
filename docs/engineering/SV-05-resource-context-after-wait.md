# Customer resource context after waits

An ordinary approved business membership can change the accountant portal's
canonical customer without updating the session/access rows already locked by
a resource operation. The previous generic commands rechecked current authority
after their advisory wait but kept the earlier customer/actor record. Their
resource intent and current context could consequently disagree.

Migration256 compares the fresh customer and actor with the original command
context after the advisory wait and before every return, including after row
waits. A changed context raises the existing unavailable error and rolls back
the complete operation. It never retargets an original request, receipt, charge
or lease. Unchanged context retains the existing reservation intent, quotas,
expiry/fencing, global admission lock and original-command recovery behavior.
The same rule covers reserve, API consumption, finalization and export lease
acquire/renew/release. Function signatures, owners and execution permissions
stay unchanged; no generic worker capability or new public SQL API is added.

The isolated synthetic matrix uses real verified-identity fixtures, canonical
accountant invitations/acceptance, and an owner-approved membership addition.
It holds the normal advisory/lease-row boundary for each of six commands. The
unchanged control must complete; a changed canonical customer must refuse with
all original usage, reservations and leases unchanged. Cleanup selects the new
approved business membership and releases only that person's original hold,
without granting any financial access. These fixtures do not claim real email
verification or provider acceptance.

Pinned PostgreSQL18.6/Node24.21.0/pnpm12.3.4 validation passed32/32 integration
cases across four files (9.55seconds): the new12-case matrix, existing quota11,
accountant4 and complete-export5. Scoped lint and diff checks pass. Coordinated
TypeScript, full hosted CI and staging verification remain pending; those are
not inferred from this focused run.

Deployment uses the normal additive migration workflow; retain256 and every
existing record during application rollback. Any later database correction
uses a reviewed restore-forward migration.

# Source-bound current migration gates

The current release head is derived by source-migration-head.mjs from the exact
source's SQL inventory. Missing, gapped, duplicate-numbered, symlinked or nonregular
inventory entries fail. There is no fallback to migration 245. Existing migration
checksum/content validation remains mandatory and unchanged.

Build, candidate release records, migration verification, backup capture and
backup manifests share this inventory. A Git build compares actual migration
names to HEAD's tracked paths and refuses extra ignored or untracked migrations.
Archive builds retain the exact archive SHA/commit and full
source comparison; deployed images retain their source/revision/digest binding.
File presence in an unreviewed checkout is not deployment authorization.

The pre-program historical allowlists through 245 remain explicit; an arbitrary
old filename or previously excluded historical head is not admitted. Additive
program heads numbered 246 onward qualify only when their exact names occur in
the selected reviewed source inventory. Candidate validation requires the newest
head. The historical restore wrapper additionally refuses using that newest head
as an older historical release. Its existing source SHA, backup suffix, project,
paths, image and expected-manifest identity checks remain mandatory.

No applied SQL migration changes here. New reviewed additive migrations therefore
do not require edits to five duplicated current-head constants. Fixtures include
the real source inventory and derive their candidate identity; a dedicated test
also exercises an explicitly synthetic next source head, wrong names, old
candidate refusal and preserved historical exclusions. Actual SQL execution,
checksums and database semantics remain the real PostgreSQL/hosted quality gate.

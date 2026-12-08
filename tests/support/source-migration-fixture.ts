import { copyFileSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Isolated validators include the actual source inventory; missing inventory
 * must fail instead of silently falling back to an old deployment head.
 */
export function copySourceMigrationFixture(repositoryRoot: string, fixtureRoot: string): void {
  const ops = join(fixtureRoot, "infra/staging/ops"), migrations = join(fixtureRoot, "packages/database/migrations");
  mkdirSync(ops, { recursive: true }); mkdirSync(migrations, { recursive: true });
  copyFileSync(join(repositoryRoot, "infra/staging/ops/source-migration-head.mjs"), join(ops, "source-migration-head.mjs"));
  for (const name of readdirSync(join(repositoryRoot, "packages/database/migrations")).filter(name => /^\d{3}_[a-z0-9_]+\.sql$/u.test(name)))
    copyFileSync(join(repositoryRoot, "packages/database/migrations", name), join(migrations, name));
}

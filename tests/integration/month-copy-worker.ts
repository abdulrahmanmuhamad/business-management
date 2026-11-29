import { processOneMonthCopy, type DatabasePool } from "@bm/database";

/**
 * Post-#227 audit F02 (migration 209): a closed month can be reopened only once its closed version is kept. Tests
 * that reopen a month run the real month-copy worker first, as the worker does on its own in a running app.
 */
export async function keepClosedMonthCopies(worker: DatabasePool): Promise<void> {
  for (let i = 0; i < 1_000; i += 1) {
    const result = await processOneMonthCopy(worker);
    if (result.status === "idle") return;
  }
  throw new Error("Month copies did not finish.");
}

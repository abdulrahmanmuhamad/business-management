import {
  beginQuickbooksWorkerSend, databaseErrorCode, endQuickbooksWorkerSend, readQuickbooksDue, saveQuickbooksWorkerEntry, saveQuickbooksWorkerTokens,
  type DatabasePool
} from "@bm/database";
import { connectionApi, QuickbooksError, sendMonth, type QbEndpoints, type QbSettings, type QbSource } from "@bm/integrations";

/**
 * QuickBooks (owner, 21 Nov 2026; migration 172): a closed month goes to each connected company by itself when the
 * accountant left "Send automatically" on. A failed try waits six hours; he can always press Send himself.
 */
export async function sendDueQuickbooks(pool: DatabasePool, secret: string, endpoints: QbEndpoints, f: typeof fetch = fetch, limit = 5): Promise<number> {
  const due = (await readQuickbooksDue(pool)).slice(0, limit);
  let sent = 0;
  for (const d of due) {
    let begun;
    try { begun = await beginQuickbooksWorkerSend(pool, d.tenant_id, d.connection_id, d.month); } catch (error) {
      console.error("BM worker QuickBooks send not started", { code: databaseErrorCode(error) });
      continue;
    }
    if (begun === null) continue;
    try {
      const source = begun.source as unknown as QbSource & { settings: QbSettings | null };
      const api = await connectionApi(f, endpoints, secret, begun.keys, t => saveQuickbooksWorkerTokens(pool, d.tenant_id, d.connection_id, t));
      const r = await sendMonth(api, source, source.settings ?? { entry_per: "day", accounts: {} }, begun.entries, (key, qbId, sync, hash) =>
        saveQuickbooksWorkerEntry(pool, { tenantId: d.tenant_id, connectionId: d.connection_id, month: d.month, key, qbId, sync, hash }));
      await endQuickbooksWorkerSend(pool, d.tenant_id, begun.send_id, true,
        { created: r.created, updated: r.updated, deleted: r.deleted, unchanged: r.unchanged, entries: r.entries, notes: [...r.notes] }, null);
      sent += 1;
    } catch (error) {
      const text = error instanceof QuickbooksError ? error.message : "QuickBooks could not be reached.";
      await endQuickbooksWorkerSend(pool, d.tenant_id, begun.send_id, false, {}, text).catch(() => undefined);
      if (!(error instanceof QuickbooksError)) console.error("BM worker QuickBooks send failed", { code: databaseErrorCode(error) });
    }
  }
  return sent;
}

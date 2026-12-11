import { createHash, randomBytes } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { createRegisterConnection, newRegisterPairingCode, pairRegisterDevice, removeRegisterDevice } from '@bm/database';
import { createHttpTenant, inspectionPool, runtimePool, withInspectionTenant } from './bm013-http-helpers';

const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const item = '<TransactionLine status="normal"><ItemLine><Description>Synthetic item</Description><SalesQuantity>1</SalesQuantity><SalesAmount>10.00</SalesAmount></ItemLine></TransactionLine>';
const tender = '<TransactionLine status="normal"><TenderInfo><Tender><TenderCode>cash</TenderCode></Tender><TenderAmount>10.50</TenderAmount><ChangeFlag>no</ChangeFlag></TenderInfo></TransactionLine>';
const raw = `<NAXML-POSJournal version="3.4"><JournalReport><SaleEvent><RegisterID>1</RegisterID><EventSequenceID>42</EventSequenceID><ReceiptDate>2026-12-10</ReceiptDate><ReceiptTime>09:02:03</ReceiptTime><TransactionDetailGroup>${item}${tender}</TransactionDetailGroup><TransactionSummary><TransactionTotalTaxNetAmount>0.50</TransactionTotalTaxNetAmount><TransactionTotalGrandAmount direction="Collected">10.50</TransactionTotalGrandAmount></TransactionSummary></SaleEvent></JournalReport></NAXML-POSJournal>`;

test('strict raw HTTP retries stay held after kill and native replays or corrections have one effect', async ({ request }) => {
  test.setTimeout(90_000);
  const pool = runtimePool(), inspect = inspectionPool();
  const target = await createHttpTenant(pool, 'Synthetic strict intake');
  const locationId = target.locations[0], token = `bmc_${randomBytes(32).toString('base64url')}`;
  const code = randomBytes(20).toString('hex');
  let deviceId: string | undefined;
  let connectionId: string | undefined;
  try {
    const page = await createRegisterConnection(pool, { sessionId: target.owner.sessionId, locationId,
      system: 'gilbarco_passport', collector: 'folder', label: 'Synthetic strict source',
      settings: { path: '/synthetic/not-read', pattern: '*.xml', poll_seconds: 15 }, secretsEnc: null, secretNames: [] });
    connectionId = page.created_id;
    if (!connectionId) throw new Error('Missing synthetic connection');
    await newRegisterPairingCode(pool, target.owner.sessionId, locationId, connectionId, hash(code));
    const device = await pairRegisterDevice(pool, { codeHash: hash(code), tokenHash: hash(token),
      name: 'Synthetic HTTP device', agentVersion: '1.1.0', platform: 'synthetic' });
    deviceId = device.device_id;
    await withInspectionTenant(inspect, target.tenantId, async client => {
      await client.query('UPDATE bm.register_intake_control SET enabled=true WHERE singleton');
      await client.query('INSERT INTO bm.register_intake_allowlist(tenant_id,connection_id,enabled,approval_reference) VALUES($1,$2,true,$3)',
        [target.tenantId, connectionId, 'SYNTHETIC FIXTURE ONLY']);
    });
    const post = async (key: string, content: string) => {
      const response = await request.post('/api/v1/connector/documents', {
        headers: { authorization: `Bearer ${token}` }, data: { documents: [{ key, content }] }
      });
      expect(response.status()).toBe(200);
      return response.json() as Promise<{ accepted: string[]; added: number; duplicates: number }>;
    };
    const count = async () => withInspectionTenant(inspect, target.tenantId, async client =>
      (await client.query<{ n: number }>('SELECT count(*)::int AS n FROM bm.register_transactions WHERE tenant_id=$1', [target.tenantId])).rows[0]?.n);
    const missingTax = raw.replace('<TransactionTotalTaxNetAmount>0.50</TransactionTotalTaxNetAmount>', '');
    expect(await post('held.xml', missingTax)).toMatchObject({ accepted: [], added: 0 });
    expect(await count()).toBe(0);
    await inspect.query('UPDATE bm.register_intake_control SET enabled=false WHERE singleton');
    expect(await post('held.xml', missingTax)).toMatchObject({ accepted: [], added: 0 });
    expect(await post('valid-but-disabled.xml', raw)).toMatchObject({ accepted: [], added: 0 });
    expect(await count()).toBe(0);
    await inspect.query('UPDATE bm.register_intake_control SET enabled=true WHERE singleton');
    expect(await post('first.xml', raw)).toMatchObject({ accepted: ['first.xml'], added: 1 });
    expect(await post('renamed.xml', raw)).toMatchObject({ accepted: ['renamed.xml'], added: 0 });
    expect(await post('first.xml', raw)).toMatchObject({ accepted: ['first.xml'], added: 0 });
    expect(await count()).toBe(1);
    const corrected = raw.replaceAll('10.50', '11.50').replace('10.00</SalesAmount>', '11.00</SalesAmount>');
    expect(await post('correction.xml', corrected)).toMatchObject({ accepted: [], added: 0 });
    const stored = await withInspectionTenant(inspect, target.tenantId, async client =>
      (await client.query('SELECT total_minor::text,tax_minor::text FROM bm.register_transactions WHERE tenant_id=$1', [target.tenantId])).rows);
    expect(stored).toEqual([{ total_minor: '1050', tax_minor: '50' }]);
    const alias = raw.replace('version="3.4"', 'version="3.5" x:version="3.4" __proto__="<"');
    expect(await post('unsupported.xml', alias)).toMatchObject({ accepted: [], added: 0 });
    expect(await count()).toBe(1);
    await removeRegisterDevice(pool, target.owner.sessionId, locationId, connectionId, deviceId);
    const revoked = await request.post('/api/v1/connector/documents', {
      headers: { authorization: `Bearer ${token}` }, data: { documents: [{ key: 'revoked.xml', content: raw }] }
    });
    expect(revoked.status()).toBe(401);
    expect(await count()).toBe(1);
  } finally {
    // Leave the durable synthetic designation/history intact; only switch the test gate off.
    try {
      await inspect.query('UPDATE bm.register_intake_control SET enabled=false WHERE singleton');
    } finally {
      await Promise.all([pool.end(), inspect.end()]);
    }
  }
});

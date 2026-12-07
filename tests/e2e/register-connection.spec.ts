import { execFile, spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';

// Owner, 6 Dec 2026: Settings → Register connection, the real store-computer connector, and POS → Live sales.
const run = promisify(execFile);
const connector = resolve(process.cwd(), 'apps/web/public/connector/bm-connector.mjs');
const fixture = resolve(process.cwd(), 'tests/fixtures/register/synthetic-pjr.xml');

test('The owner connects a register, pairs the store computer and sees its sales live', async ({ browser, baseURL }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Register [live]');
  const station = target.locations[0];
  const exportDir = await mkdtemp(join(tmpdir(), 'bm-register-export-')), stateDir = await mkdtemp(join(tmpdir(), 'bm-register-state-'));
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 1280, height: 980 });
  try {
    await owner.goto(`/settings?location=${station}`);
    await owner.getByRole('link', { name: 'Open Register connection' }).click();
    await expect(owner.getByRole('heading', { name: 'Register connection', level: 1 })).toBeVisible();
    await expect(owner.getByRole('heading', { name: 'How it works' })).toBeVisible();

    // Choose the register, see its steps, pick the shared-folder way and fill the details.
    await owner.getByRole('radio', { name: /Gilbarco Passport/u }).click();
    await expect(owner.getByText('"Generate Transaction Level Detail (PJR)" is on', { exact: false })).toBeVisible();
    await owner.getByRole('radio', { name: /Shared folder/u }).check();
    await owner.getByLabel('Name').fill('Front register');
    await owner.getByRole('button', { name: 'Save and continue' }).click();
    await expect(owner.getByText('Check the highlighted fields.')).toBeVisible();
    await owner.getByLabel('Folder path on the store computer').fill(exportDir);
    await owner.getByLabel('Check for new sales every (seconds)').fill('5');
    await owner.getByRole('button', { name: 'Save and continue' }).click();
    await expect(owner.getByText('Register connection saved.')).toBeVisible();
    await expect(owner.getByRole('heading', { name: 'Front register' })).toBeVisible();
    await expect(owner.getByText('Waiting for the store computer')).toBeVisible();

    // A one-time code and the commands for the store computer.
    await owner.getByRole('button', { name: 'Get a pairing code' }).click();
    const code = (await owner.locator('.register-code').textContent())?.trim() ?? '';
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u);
    await expect(owner.locator('.register-command code').first()).toContainText(`/connector/install.sh | sudo bash -s -- ${baseURL} ${code}`);
    await owner.screenshot({ path: info.outputPath('register-pairing.png'), fullPage: true });

    // The connector downloads from the app as served.
    const served = await owner.request.get('/connector/bm-connector.mjs');
    expect(served.ok()).toBe(true);
    expect(await served.text()).toBe(await readFile(connector, 'utf8'));

    // The store computer pairs with the code (only once).
    const env = { ...process.env, BM_CONNECTOR_DIR: stateDir };
    const paired = await run(process.execPath, [connector, 'pair', baseURL ?? '', code.toLowerCase(), '--name', 'Back room mini PC'], { env });
    expect(paired.stdout).toContain('Connected to Register [live] location A');
    await expect(run(process.execPath, [connector, 'pair', baseURL ?? '', code], { env: { ...env, BM_CONNECTOR_DIR: `${stateDir}-2` } })).rejects.toThrow(/not valid/u);

    // A sale file appears in the register's export folder; the connector checks, then sends it.
    const file = join(exportDir, 'PJR_1001.xml');
    await writeFile(file, await readFile(fixture, 'utf8'));
    const old = new Date(Date.now() - 60_000); await utimes(file, old, old);
    const checked = await run(process.execPath, [connector, 'check'], { env });
    expect(checked.stdout).toContain('1 matching file(s), 1 not sent yet.');
    const agent = spawn(process.execPath, [connector, 'run'], { env });
    let output = ''; agent.stdout.on('data', (c: Buffer) => { output += c.toString(); });
    await expect.poll(() => output, { timeout: 30_000 }).toContain('new sale(s)');
    await expect.poll(async () => (await inspect.query("SELECT count(*)::int AS n FROM bm.register_transactions WHERE tenant_id = $1", [target.tenantId])).rows[0]?.n, { timeout: 10_000 }).toBe(4);

    await owner.reload();
    await expect(owner.locator('.register-pill').first()).toHaveText('Live');
    await expect(owner.locator('.register-devices').getByText('Back room mini PC')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('register-live.png'), fullPage: true });

    // POS → Live sales on the day of the sales.
    await owner.goto(`/pos/live?location=${station}&date=2026-12-02`);
    await expect(owner.getByRole('heading', { name: 'Live sales', level: 1 })).toBeVisible();
    await expect(owner.getByLabel('Day totals')).toContainText('Sales total (with tax, after refunds)$22.57');
    await expect(owner.getByRole('row', { name: /Credit/u })).toContainText('$20.00');
    await expect(owner.getByRole('row', { name: /^REG /u })).toContainText('6.252');
    await expect(owner.getByRole('row', { name: /COKE 20OZ/u }).first()).toBeVisible();
    await owner.screenshot({ path: info.outputPath('register-sales.png'), fullPage: true });

    // Removing the computer stops it.
    await owner.goto(`/settings/register?location=${station}`);
    await owner.getByRole('button', { name: 'Remove' }).click();
    await owner.getByRole('dialog').getByRole('button', { name: 'Remove' }).click();
    await expect(owner.getByText('Store computer removed.')).toBeVisible();
    await expect(owner.getByText('Waiting for the store computer')).toBeVisible();
    agent.kill('SIGTERM');
    await expect(run(process.execPath, [connector, 'check'], { env })).rejects.toThrow(/not connected/u);
  } finally {
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end(), rm(exportDir, { recursive: true, force: true }), rm(stateDir, { recursive: true, force: true })]);
  }
});

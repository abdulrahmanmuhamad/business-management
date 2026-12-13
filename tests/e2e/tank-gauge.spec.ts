import { execFile, spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { expect, test } from '@playwright/test';
import { readFuelLedger, saveFuelLedgerSettings, setFuelLedgerStart } from '@bm/database';
import { actorContext, createHttpTenant, inspectionPool, runtimePool } from './bm013-http-helpers';
// @ts-expect-error plain JavaScript test helper
import { startVeederRootSimulator } from '../support/veeder-root-simulator.mjs';

// Owner, 12 Dec 2026: Settings → Tank gauge, the real store-computer program reading a (simulated) Veeder-Root console,
// and the Fuel page's live levels, the gauge's deliveries and its alarms. Then the other ways of connecting.
const run = promisify(execFile);
const connector = resolve(process.cwd(), 'apps/web/public/connector/bm-connector.mjs');

test('The owner connects the tank gauge, pairs the store computer and sees live levels, deliveries and alarms', async ({ browser, baseURL }, info) => {
  test.setTimeout(240_000);
  const pool = runtimePool(), inspect = inspectionPool(), target = await createHttpTenant(pool, 'Gauge [live]');
  const station = target.locations[0], sessionId = target.owner.sessionId;
  const today = (await readFuelLedger(pool, { sessionId, locationId: station, throughDate: '2026-01-01' })).today;
  await saveFuelLedgerSettings(pool, { sessionId, locationId: station, expectedVersion: 0, dieselEnabled: false, midMode: 'none', capacities: { regular: 12000, premium: 10000, diesel: null, mid: null } });
  await setFuelLedgerStart(pool, { sessionId, locationId: station, starts: (['regular', 'premium'] as const).map((product) => ({ product, start_date: `${today.slice(0, 8)}01`, opening: 5000 })) });
  const [y, m, d] = today.split('-').map(Number) as [number, number, number];
  const sim = await startVeederRootSimulator({
    securityCode: 'QX12AB',
    deliveries: [{ tank: 1, product: '1', start: new Date(y, m - 1, d, 6, 10), end: new Date(y, m - 1, d, 6, 42), startVolume: 1200, endVolume: 7190.5, startHeight: 14.2, endHeight: 58.9 }],
    alarms: [{ tank: 2, code: 5 }]
  }) as { port: number; received: string[]; close: () => Promise<void> };
  const stateDir = await mkdtemp(join(tmpdir(), 'bm-tank-state-'));
  const ownerContext = await actorContext(browser, target.owner), owner = await ownerContext.newPage();
  await owner.setViewportSize({ width: 1280, height: 980 });
  let agent: ReturnType<typeof spawn> | undefined;
  try {
    await owner.goto(`/settings?location=${station}`);
    await owner.getByRole('link', { name: 'Open Tank gauge' }).click();
    await expect(owner.getByRole('heading', { name: 'Tank gauge', level: 1 })).toBeVisible();

    // Veeder-Root TLS4C over the station network, with the console's security code.
    await owner.getByRole('radio', { name: /Veeder-Root/u }).first().click();
    await expect(owner.getByLabel('Model')).toHaveValue('tls4c');
    for (const way of ['Store computer on the station network', 'Store computer on the serial cable', 'Secure tunnel (no computer at the station)', 'Veeder-Root cloud (Device Management API)']) {
      await expect(owner.getByRole('radio', { name: new RegExp(way.replace(/[()]/gu, '\\$&'), 'u') })).toBeVisible();
    }
    // The chosen way comes with full instructions, and notes for the chosen model (owner, 13 Dec 2026).
    await expect(owner.getByRole('heading', { name: 'How to set it up: Store computer on the station network' })).toBeVisible();
    await expect(owner.getByText('TLS4C:', { exact: false }).first()).toBeVisible();
    await owner.getByLabel('Model').selectOption('tls_350');
    await owner.getByRole('radio', { name: /Veeder-Root cloud/u }).check();
    await expect(owner.getByText('The TLS-350 cannot connect to Veeder-Root', { exact: false }).first()).toBeVisible();
    await owner.getByRole('radio', { name: /station network/u }).check();
    await expect(owner.getByText('Ethernet TCP/IP interface card', { exact: false }).first()).toBeVisible();
    await owner.getByLabel('Model').selectOption('tls4c');
    await owner.getByRole('button', { name: 'Save and continue' }).click();
    await expect(owner.getByText('Check the highlighted fields.')).toBeVisible();
    await owner.getByLabel('Gauge IP address').fill('127.0.0.1');
    await owner.getByLabel('Gauge network port').fill(String(sim.port));
    await owner.getByLabel('Gauge security code (optional)').fill('QX12AB');
    await owner.getByLabel('Read the gauge every (seconds)').fill('60');
    await owner.screenshot({ path: info.outputPath('tank-gauge-new.png'), fullPage: true });
    await owner.getByRole('button', { name: 'Save and continue' }).click();
    await expect(owner.getByText('Tank gauge connection saved.')).toBeVisible();
    await expect(owner.locator('.register-pill').first()).toHaveText('Waiting for the store computer');

    // Pair the store computer with a one-time code; the code makes it a tank gauge reader.
    await owner.getByRole('button', { name: 'Get a pairing code' }).click();
    const code = (await owner.locator('.register-code').textContent())?.trim() ?? '';
    expect(code).toMatch(/^[A-Z2-9]{4}-[A-Z2-9]{4}$/u);
    const env = { ...process.env, BM_CONNECTOR_DIR: stateDir };
    const paired = await run(process.execPath, [connector, 'pair', baseURL ?? '', code, '--name', 'Back office Pi'], { env });
    expect(paired.stdout).toContain('tank gauge');
    const checked = await run(process.execPath, [connector, 'check'], { env });
    expect(checked.stdout).toContain('Reached the gauge');
    agent = spawn(process.execPath, [connector, 'run'], { env });
    await expect.poll(async () => (await inspect.query("SELECT count(*)::int AS n FROM bm.tank_gauge_readings WHERE tenant_id = $1", [target.tenantId])).rows[0]?.n,
      { timeout: 30_000 }).toBeGreaterThanOrEqual(2);
    expect(sim.received.every((c) => ['i20100', 'i20200', 'i20500', 'i25100', 'i21200'].includes(c))).toBe(true);

    // The settings page shows the tanks; the owner sets their grades.
    await owner.reload();
    await expect(owner.locator('.register-pill').first()).toHaveText('Live');
    await owner.getByLabel('Tank 1 grade').selectOption('regular');
    await owner.getByLabel('Tank 2 grade').selectOption('premium');
    await owner.getByRole('button', { name: 'Save tank grades' }).click();
    await expect(owner.getByText('Tank grades saved.')).toBeVisible();
    await owner.screenshot({ path: info.outputPath('tank-gauge-live.png'), fullPage: true });

    // Fill the fuel table after each business day: closing and deliveries from the gauge, sold from the register.
    await owner.getByRole('switch', { name: /Fill the fuel table from the tank gauge and the register/u }).click();
    await owner.getByRole('button', { name: 'Turn on' }).click();
    await expect(owner.getByText('The fuel table will be filled after each business day.')).toBeVisible();
    await expect(owner.getByRole('switch', { name: /Fill the fuel table/u })).toBeChecked();
    await expect(owner.getByText(/^On since /u)).toBeVisible();
    // Monthly CSLD compliance: this console reports no leak tests yet, so this month is still in progress.
    await owner.getByRole('link', { name: 'Tank compliance (CSLD leak tests by month)' }).click();
    await expect(owner.getByRole('heading', { name: 'Tank compliance', level: 1 })).toBeVisible();
    await expect(owner.getByRole('button', { name: 'Print or save as PDF' })).toBeVisible();
    // Connected today: only this month is shown; months before the gauge was connected are not "missing".
    await expect(owner.locator('.tank-compliance__month')).toHaveCount(1);
    const thisMonth = owner.locator('.tank-compliance__month').first();
    await expect(thisMonth.locator('.register-pill')).toHaveText('In progress');
    await expect(thisMonth.getByRole('row', { name: /No test yet this month/u })).toHaveCount(2);
    await owner.screenshot({ path: info.outputPath('tank-compliance.png'), fullPage: true });

    // The Fuel page: live levels, the gauge's alarm and the delivery it saw next to what was entered.
    await owner.goto(`/operations?location=${station}&module=fuel&date=${today}`);
    await expect(owner.getByText(/Live from the tank gauge/u)).toBeVisible();
    const tanks = owner.getByRole('region', { name: 'Tanks now' });
    await expect(tanks.getByText('6,235')).toBeVisible();
    await expect(tanks.getByText('3,120')).toBeVisible();
    await expect(owner.getByRole('alert').filter({ hasText: 'Tank gauge alarms (1)' })).toContainText('Low product alarm');
    const deliveries = owner.getByRole('region', { name: 'Deliveries the tank gauge saw' });
    await expect(deliveries.getByRole('row', { name: /Regular/u })).toContainText('5,991');
    await expect(deliveries.getByRole('row', { name: /Regular/u })).toContainText('Not entered');
    await expect(owner.getByRole('heading', { name: 'Filled automatically' })).toBeVisible();
    await expect(owner.getByText('The first day is filled after today’s business day closes', { exact: false })).toBeVisible();
    await owner.screenshot({ path: info.outputPath('tank-gauge-fuel.png'), fullPage: true });

    // The alarm also reached the owner's notices.
    await expect.poll(async () => (await inspect.query("SELECT count(*)::int AS n FROM bm.notification_inbox WHERE tenant_id = $1 AND kind = 'tank_gauge_alarm'", [target.tenantId])).rows[0]?.n).toBeGreaterThanOrEqual(1);

    // Switch to the secure tunnel: no computer, a tunnel address, and the router steps.
    await owner.goto(`/settings/tank-gauge?location=${station}`);
    await owner.getByRole('button', { name: 'Change details' }).click();
    await owner.getByRole('radio', { name: /Secure tunnel/u }).check();
    await expect(owner.getByText('Changing how the app reaches the gauge removes the paired store computers.', { exact: false })).toBeVisible();
    await owner.getByLabel("Router's WireGuard public key").fill('kS8fJ2gXg6rD0yWQm0p6bZ3yW7d8m1n2o3p4q5r6s7A=');
    await owner.getByRole('button', { name: 'Save details' }).click();
    await expect(owner.getByText('Saved.')).toBeVisible();
    await expect(owner.getByText(/This station’s tunnel address is 10\.88\.\d+\.\d+/u)).toBeVisible();
    await expect(owner.getByRole('heading', { name: 'Store computer' })).toHaveCount(0);
    await expect(owner.locator('.register-pill').first()).toHaveText('Waiting for the first reading through the tunnel');
    await owner.screenshot({ path: info.outputPath('tank-gauge-tunnel.png'), fullPage: true });
    await expect.poll(async () => (await run(process.execPath, [connector, 'check'], { env }).then(() => 'ok', (e: Error) => e.message)), { timeout: 10_000 }).toMatch(/not connected/u);

    // The Veeder-Root cloud: details saved, reading comes later.
    await owner.getByRole('button', { name: 'Change details' }).click();
    await owner.getByRole('radio', { name: /Veeder-Root cloud/u }).check();
    await owner.getByLabel('Veeder-Root site ID').fill('SITE-1');
    await owner.getByLabel('API key').fill('synthetic-api-key');
    await owner.getByRole('button', { name: 'Save details' }).click();
    await expect(owner.locator('.register-pill').first()).toHaveText('Saved. Coming soon');
    await expect(owner.getByText('This connection starts reading once', { exact: false }).first()).toBeVisible();
    expect(await owner.content()).not.toContain('synthetic-api-key');
  } finally {
    agent?.kill('SIGTERM');
    await ownerContext.close();
    await Promise.all([pool.end(), inspect.end(), sim.close(), rm(stateDir, { recursive: true, force: true })]);
  }
});

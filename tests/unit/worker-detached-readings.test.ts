import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';

// Audit OPS-WORKER-01: a POS or invoice reading that fails on a lost connection must not escape as an unhandled
// rejection; it goes to the database back-off and the worker reports it on /ready.
const mocks = vi.hoisted(() => {
  const idle = () => vi.fn(async () => ({ status: 'idle' }));
  const lost = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
  return {
    lost, idle,
    pos: vi.fn(async () => { throw lost; }), invoice: vi.fn(async () => { throw lost; }), license: vi.fn(async () => { throw lost; }),
    fuel: vi.fn(async () => 0), end: vi.fn(async () => {}),
    licenseDelivery: vi.fn(async () => ({ status: 'idle' })), noticeDelivery: vi.fn(async () => ({ status: 'idle' })),
    emailTransport: { send: vi.fn(async () => 'accepted' as const) },
    licenseHealth: vi.fn(async () => true)
  };
});
vi.mock('@bm/database', () => {
  const idle = async () => ({ status: 'idle' });
  return {
    createDatabasePool: () => ({ end: mocks.end }), databaseErrorCode: (error: { code?: string }) => error?.code ?? 'UNKNOWN',
    listenForWorkerWake: () => ({ listening: false, ensure: () => undefined, close: async () => undefined }),
    processOneFoundationDelivery: idle, processOneNotificationEvent: idle, scheduleOneVoidSummary: idle, scheduleOnePosReportReminder: idle,
    scheduleDueLicenseReminders: idle, licenseReminderDeliveryHealthy: mocks.licenseHealth,
    endDueGuests: idle, convertDueWeekendCash: async () => 0, runCalendarAutocopy: async () => 0, runFuelAutoFill: async () => 0, closeTankComplianceMonths: async () => 0, closeForgottenClocks: async () => 0, countAutomaticShifts: async () => 0, processOneMonthCopy: idle,
    reportDeliveryChannels: async () => undefined, processOneEvidenceJobEnqueue: idle, processOneEvidenceVerificationJobEnqueue: idle,
    processOneEvidenceNoopJob: idle, processOnePncReconciliation: idle, processOneOperationalReport: idle,
    notificationDispatchHealthy: async () => true, withWorkerTransaction: async () => true
  };
});
vi.mock('@bm/integrations', () => ({ createLocalPrivateObjectStorage: () => ({}),
  createNotificationTransport: (adapters: { email?: unknown }) => ({ email: adapters.email }), createEmailNotificationTransport: () => mocks.emailTransport }));
vi.mock('../../apps/worker/src/notifications.js', () => ({ processOneNotificationDispatch: mocks.noticeDelivery, processOneAccountantMail: async () => ({ status: 'idle' }) }));
vi.mock('../../apps/worker/src/evidence-verification.js', () => ({ processOneEvidenceVerificationWork: async () => ({ status: 'idle' }) }));
vi.mock('../../apps/worker/src/fuel-reconciliation.js', () => ({ saveDueFuelReconciliations: mocks.fuel }));
vi.mock('../../apps/worker/src/pnc-ingestion.js', () => ({ processOnePncIngestionWork: async () => ({ status: 'idle' }), syntheticPncAdapter: { kind: 'synthetic' } }));
vi.mock('../../apps/worker/src/pos-reading.js', () => ({ processOnePosReading: mocks.pos }));
vi.mock('../../apps/worker/src/pos-ai-reader.js', () => ({ claudePosReader: () => ({}), POS_AI_MODEL: 'synthetic' }));
vi.mock('../../apps/worker/src/license-work.js', () => ({ processOneLicenseReading: mocks.license, processOneLicenseReminderDelivery: mocks.licenseDelivery }));
vi.mock('../../apps/worker/src/fuel-invoice-reader.js', () => ({ processOneFuelInvoiceReading: mocks.invoice, claudeInvoiceReader: () => ({}) }));
import { createWorkerRuntime } from '../../apps/worker/src/runtime.js';

describe('detached worker readings', () => {
  let runtime: ReturnType<typeof createWorkerRuntime> | undefined;
  afterEach(async () => { await runtime?.close(); vi.restoreAllMocks(); });
  it('drains and checks license email while unrelated notice dispatch stays disabled', async () => {
    mocks.licenseDelivery.mockClear(); mocks.noticeDelivery.mockClear(); mocks.licenseHealth.mockClear();
    runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test',
      privateObjectStorageRoot: resolve('.local/synthetic-detached'), port: 3001, pollInterval: 60000,
      licenseReminderEmail: { from: 'synthetic@example.invalid', apiKey: 'synthetic' } });
    await runtime.poll();
    expect(mocks.licenseDelivery).toHaveBeenCalledWith(expect.anything(), { email: mocks.emailTransport }, expect.any(String));
    expect(mocks.licenseHealth).toHaveBeenCalledTimes(1);
    expect(mocks.noticeDelivery).not.toHaveBeenCalled();
  });
  it('turn a lost connection into a database back-off, not an unhandled rejection', async () => {
    const unhandled: unknown[] = [];
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const listener = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', listener);
    try {
      runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test', pncClaudeApiKey: 'synthetic',
        privateObjectStorageRoot: resolve('.local/synthetic-detached'), port: 3001, pollInterval: 60000 } as Parameters<typeof createWorkerRuntime>[0]);
      await runtime.poll();
      await new Promise((done) => setTimeout(done, 50));
      expect(mocks.pos).toHaveBeenCalledTimes(1);
      expect(mocks.invoice).toHaveBeenCalledTimes(1);
      expect(mocks.license).toHaveBeenCalledTimes(1);
      expect(unhandled).toEqual([]);
      const logged = errors.mock.calls.map((call) => String(call[0]));
      expect(logged).toEqual(expect.arrayContaining(['BM worker pos_reading_failed', 'BM worker fuel_invoice_reading_failed', 'BM worker license_reading_failed']));
    } finally { process.off('unhandledRejection', listener); }
  });
  it('builds month-end fuel files beside the poll, a few at a time', async () => {
    let finish: (n: number) => void = () => undefined;
    mocks.fuel.mockImplementationOnce(() => new Promise<number>((done) => { finish = done; }));
    runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test',
      privateObjectStorageRoot: resolve('.local/synthetic-detached'), port: 3001, pollInterval: 60000 });
    await runtime.poll(); // returns while the fuel files are still being built
    expect(mocks.fuel).toHaveBeenCalledWith(expect.anything(), expect.anything(), undefined, 4);
    finish(0);
  });
});

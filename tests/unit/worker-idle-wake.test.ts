import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => {
  const idle = () => vi.fn(async () => ({ status: 'idle' }));
  return {
    foundation: idle(), notification: idle(), voidSummary: idle(), posReminder: idle(), licenseReminder: idle(), guests: idle(), cash: vi.fn(async () => 0), enqueue: idle(),
    verificationEnqueue: idle(), verification: idle(), evidence: idle(),
    reconciliation: idle(), reporting: idle(), pnc: idle(), end: vi.fn(async () => {}),
    unresolved: vi.fn(async (): Promise<Record<string, number>> => ({})),
    wake: undefined as (() => void) | undefined, listening: false, ensured: 0
  };
});
vi.mock('@bm/database', () => ({
  createDatabasePool: () => ({ end: mocks.end }), databaseErrorCode: () => 'UNKNOWN',
  listenForWorkerWake: (_url: string, onWake: () => void) => { mocks.wake = onWake; return { get listening() { return mocks.listening; }, ensure: () => { mocks.ensured += 1; }, close: async () => undefined }; },
  processOneFoundationDelivery: mocks.foundation, processOneNotificationEvent: mocks.notification,
  scheduleDueLicenseReminders: mocks.licenseReminder, licenseReminderDeliveryHealthy: async () => true,
  scheduleOneVoidSummary: mocks.voidSummary, scheduleOnePosReportReminder: mocks.posReminder, endDueGuests: mocks.guests, convertDueWeekendCash: mocks.cash, runCalendarAutocopy: vi.fn(async () => 0), runFuelAutoFill: vi.fn(async () => 0), closeTankComplianceMonths: vi.fn(async () => 0), closeForgottenClocks: vi.fn(async () => 0), countAutomaticShifts: vi.fn(async () => 0), processOneMonthCopy: vi.fn(async () => ({ status: 'idle' })), reportDeliveryChannels: vi.fn(async () => undefined), processOneEvidenceJobEnqueue: mocks.enqueue,
  processOneEvidenceVerificationJobEnqueue: mocks.verificationEnqueue,
  processOneEvidenceNoopJob: mocks.evidence, processOnePncReconciliation: mocks.reconciliation,
  processOneOperationalReport: mocks.reporting, notificationDispatchHealthy: async () => true, readWorkerUnresolvedFailures: mocks.unresolved,
  withWorkerTransaction: async () => true
}));
vi.mock('../../apps/worker/src/customer-exports.js', () => ({ processOneCustomerExport: async () => ({ status: 'idle' }) }));
vi.mock('../../apps/worker/src/tank-gauge-tunnel.js', () => ({ processOneTankGaugeTunnelRead: async () => ({ status: 'idle' }) }));
vi.mock('@bm/integrations', () => ({
  createLocalPrivateObjectStorage: () => ({}), createNotificationTransport: () => ({})
}));
vi.mock('../../apps/worker/src/evidence-verification.js', () => ({
  processOneEvidenceVerificationWork: mocks.verification
}));
vi.mock('../../apps/worker/src/fuel-reconciliation.js', () => ({
  saveDueFuelReconciliations: vi.fn(async () => 0)
}));
vi.mock('../../apps/worker/src/pnc-ingestion.js', () => ({
  processOnePncIngestionWork: mocks.pnc, syntheticPncAdapter: { kind: 'synthetic' }
}));
import { createWorkerRuntime } from '../../apps/worker/src/runtime.js';


// Security and performance review M3 (migration 278): an idle worker slows to one check every few seconds, and the
// wake signal brings it back at once.
describe('idle worker slows down and wakes on new work', () => {
  let runtime: ReturnType<typeof createWorkerRuntime> | undefined;
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    for (const mock of Object.values(mocks)) if (typeof mock === 'function' && 'mockClear' in mock) mock.mockClear();
    mocks.reporting.mockReset(); mocks.reporting.mockResolvedValue({ status: 'idle' });
    mocks.licenseReminder.mockReset(); mocks.licenseReminder.mockResolvedValue({ status: 'idle' });
    mocks.unresolved.mockReset(); mocks.unresolved.mockResolvedValue({});
    mocks.wake = undefined; mocks.listening = false; mocks.ensured = 0;
  });
  afterEach(async () => { await runtime?.close(); vi.useRealTimers(); vi.restoreAllMocks(); });
  const start = (idlePollMax?: number) => {
    runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test',
      privateObjectStorageRoot: resolve('.local/synthetic-idle-wake'), port: 3001, pollInterval: 250, ...(idlePollMax === undefined ? {} : { idlePollMax }) });
  };
  const checksDuring = async (ms: number) => { const before = mocks.foundation.mock.calls.length; await vi.advanceTimersByTimeAsync(ms); return mocks.foundation.mock.calls.length - before; };

  it('slows to the idle maximum once the wake signal is listening', async () => {
    start(5000);
    mocks.listening = true; mocks.wake?.(); // the listener connected
    await vi.advanceTimersByTimeAsync(60_000); // well past 40 quiet checks
    expect(await checksDuring(20_000)).toBeLessThanOrEqual(5);
  });

  it('stays at one check a second without the wake signal', async () => {
    start(5000);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await checksDuring(10_000)).toBeGreaterThanOrEqual(9);
  });

  it('checks again at once when work is committed', async () => {
    start(5000);
    mocks.listening = true; mocks.wake?.();
    await vi.advanceTimersByTimeAsync(60_000);
    await vi.advanceTimersByTimeAsync(10); // settle into a long idle wait
    mocks.wake?.();
    expect(await checksDuring(300)).toBeGreaterThanOrEqual(1);
  });

  it('keeps full speed while work keeps coming', async () => {
    mocks.foundation.mockResolvedValue({ status: 'processed' });
    start(5000);
    mocks.listening = true; mocks.wake?.();
    expect(await checksDuring(5_000)).toBeGreaterThanOrEqual(15);
    mocks.foundation.mockResolvedValue({ status: 'idle' });
  });

  it('asks the listener to connect only after a check reached the database', async () => {
    start(5000);
    expect(mocks.ensured).toBe(0);
    await vi.advanceTimersByTimeAsync(300);
    expect(mocks.ensured).toBeGreaterThanOrEqual(1);
  });
});

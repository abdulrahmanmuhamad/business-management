import { afterEach, describe, expect, it, vi } from 'vitest';

// One database outage counts once, however many idle connections it drops (found when the month-copy job added one).
const mocks = vi.hoisted(() => ({ onIdle: undefined as undefined | (() => void), query: vi.fn() }));
vi.mock('@bm/database', () => {
  const lost = () => Promise.reject(Object.assign(new Error('lost'), { code: 'ECONNRESET' }));
  return {
    createDatabasePool: (_url: string, onIdle: () => void) => { mocks.onIdle = onIdle; return { end: async () => undefined }; },
    listenForWorkerWake: () => ({ listening: false, ensure: () => undefined, close: async () => undefined }),
    databaseErrorCode: (error: { code?: string }) => error?.code ?? 'UNKNOWN',
    processOneFoundationDelivery: lost, processOneNotificationEvent: lost, scheduleOneVoidSummary: lost, scheduleOnePosReportReminder: lost,
    scheduleDueLicenseReminders: lost, licenseReminderDeliveryHealthy: lost,
    endDueGuests: lost, convertDueWeekendCash: lost, runCalendarAutocopy: lost, runFuelAutoFill: lost, closeTankComplianceMonths: lost, closeForgottenClocks: lost, countAutomaticShifts: lost, processOneMonthCopy: lost,
    reportDeliveryChannels: lost, processOneEvidenceJobEnqueue: lost, processOneEvidenceVerificationJobEnqueue: lost,
    processOneEvidenceNoopJob: lost, processOnePncReconciliation: lost, processOneOperationalReport: lost,
    notificationDispatchHealthy: lost, withWorkerTransaction: lost
  };
});
vi.mock('@bm/integrations', () => ({ createLocalPrivateObjectStorage: () => ({}), createNotificationTransport: () => ({}) }));
import { createWorkerRuntime } from '../../apps/worker/src/runtime.js';

describe('worker database back-off', () => {
  afterEach(() => { vi.restoreAllMocks(); });
  it('does not grow with every idle connection one outage drops', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    const runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test', port: 3001, pollInterval: 1000 } as Parameters<typeof createWorkerRuntime>[0]);
    try {
      const start = Date.now();
      const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
      for (let i = 0; i < 5; i++) mocks.onIdle?.(); // five idle connections dropped by one outage: wait 1 s, not 16 s
      clock.mockReturnValue(start + 1001);
      await runtime.poll(); // the retry after 1 s fails again: now wait 2 s
      const waits = errors.mock.calls.map((call) => (call[1] as { retryInMs?: number } | undefined)?.retryInMs).filter((n): n is number => n !== undefined);
      expect(waits).toEqual([2000]);
    } finally { await runtime.close(); }
  });
});

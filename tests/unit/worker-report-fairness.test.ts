import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => {
  const idle = () => vi.fn(async () => ({ status: 'idle' }));
  return {
    foundation: idle(), notification: idle(), voidSummary: idle(), posReminder: idle(), guests: idle(), cash: vi.fn(async () => 0), enqueue: idle(),
    verificationEnqueue: idle(), verification: idle(), evidence: idle(),
    reconciliation: idle(), reporting: idle(), pnc: idle(), end: vi.fn(async () => {})
  };
});
vi.mock('@bm/database', () => ({
  createDatabasePool: () => ({ end: mocks.end }), databaseErrorCode: () => 'UNKNOWN',
  processOneFoundationDelivery: mocks.foundation, processOneNotificationEvent: mocks.notification,
  scheduleOneVoidSummary: mocks.voidSummary, scheduleOnePosReportReminder: mocks.posReminder, endDueGuests: mocks.guests, convertDueWeekendCash: mocks.cash, runCalendarAutocopy: vi.fn(async () => 0), closeForgottenClocks: vi.fn(async () => 0), processOneMonthCopy: vi.fn(async () => ({ status: 'idle' })), reportDeliveryChannels: vi.fn(async () => undefined), processOneEvidenceJobEnqueue: mocks.enqueue,
  processOneEvidenceVerificationJobEnqueue: mocks.verificationEnqueue,
  processOneEvidenceNoopJob: mocks.evidence, processOnePncReconciliation: mocks.reconciliation,
  processOneOperationalReport: mocks.reporting, notificationDispatchHealthy: async () => true,
  withWorkerTransaction: async () => true
}));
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

describe('bounded report backlog fairness', () => {
  let runtime: ReturnType<typeof createWorkerRuntime> | undefined;
  let elapsed = 0;
  const current = () => { if (runtime === undefined) throw Error('Worker not initialized'); return runtime; };
  beforeEach(() => {
    elapsed = 0;
    for (const mock of Object.values(mocks)) mock.mockClear();
    mocks.reporting.mockReset(); mocks.reporting.mockResolvedValue({ status: 'idle' });
    vi.spyOn(performance, 'now').mockImplementation(() => elapsed);
    runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test',
      privateObjectStorageRoot: resolve('.local/synthetic-report-fairness'), port: 3001, pollInterval: 60000 });
  });
  afterEach(async () => { await runtime?.close(); vi.restoreAllMocks(); });
  it('drains at most eight independent report jobs and still visits the other consumers', async () => {
    mocks.reporting.mockResolvedValue({ status: 'succeeded' });
    await current().poll();
    expect(mocks.reporting).toHaveBeenCalledTimes(8);
    expect(mocks.foundation).toHaveBeenCalledTimes(1);
    expect(mocks.notification).toHaveBeenCalledTimes(1);
    expect(mocks.pnc).toHaveBeenCalledTimes(1);
  });
  it('stops immediately when the report queue is idle', async () => {
    mocks.reporting.mockResolvedValueOnce({ status: 'succeeded' });
    await current().poll();
    expect(mocks.reporting).toHaveBeenCalledTimes(2);
  });
  it('yields between reports after one second without interrupting a claimed job', async () => {
    const pending = Array.from({ length: 16 }, () => ({ status: 'succeeded' }));
    mocks.reporting.mockImplementation(async () => { elapsed += 600; const next = pending.shift(); if (next === undefined) throw Error('No pending report'); return next; });
    await current().poll();
    expect(pending).toHaveLength(14);
    expect(mocks.reporting).toHaveBeenCalledTimes(2);
    expect(mocks.pnc).toHaveBeenCalledTimes(1);
  });
  it('retains a quarantined report failure across idle work and database readiness', async () => {
    await new Promise<void>(resolveListen => current().server.listen(0, '127.0.0.1', resolveListen));
    const address = current().server.address();
    if (address === null || typeof address === 'string') throw Error('No listener');
    const ready = () => fetch(`http://127.0.0.1:${address.port}/ready`);
    mocks.reporting.mockResolvedValueOnce({ status: 'quarantined' });
    await current().poll(); await current().poll();
    const failed = await ready();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ database: 'ready', lastFailure: 'quarantined' });
    mocks.reporting.mockResolvedValueOnce({ status: 'succeeded' });
    await current().poll();
    expect((await ready()).status).toBe(200);
  });
  // Post-#240 audit CP16: an unrelated consumer's success does not clear a retained report failure.
  it('keeps a quarantined report failure when other work succeeds, and clears it when reports succeed again', async () => {
    await new Promise<void>(resolveListen => current().server.listen(0, '127.0.0.1', resolveListen));
    const address = current().server.address();
    if (address === null || typeof address === 'string') throw Error('No listener');
    const ready = () => fetch(`http://127.0.0.1:${address.port}/ready`);
    mocks.reporting.mockResolvedValueOnce({ status: 'quarantined' });
    await current().poll();
    mocks.evidence.mockResolvedValueOnce({ status: 'succeeded' });
    mocks.foundation.mockResolvedValueOnce({ status: 'processed' });
    await current().poll();
    const failed = await ready();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ lastFailure: 'quarantined' });
    // A second consumer's failure is kept on its own: the reports success clears only the reports failure.
    mocks.pnc.mockResolvedValueOnce({ status: 'retryable' });
    mocks.reporting.mockResolvedValueOnce({ status: 'succeeded' });
    await current().poll();
    expect(await (await ready()).json()).toMatchObject({ lastFailure: 'retryable' });
    mocks.pnc.mockResolvedValueOnce({ status: 'succeeded' });
    await current().poll();
    expect((await ready()).status).toBe(200);
  });
  it('does not claim another report or OCR job after shutdown begins', async () => {
    let finish: ((value: { status: string }) => void) | undefined;
    mocks.reporting.mockImplementationOnce(() => new Promise(resolveReport => { finish = resolveReport; }));
    const poll = current().poll();
    // Earlier consumers finish before the controlled report has been claimed.
    while (finish === undefined) await Promise.resolve();
    const closing = current().close();
    finish({ status: 'succeeded' });
    await Promise.all([poll, closing]);
    expect(mocks.reporting).toHaveBeenCalledTimes(1);
    expect(mocks.pnc).not.toHaveBeenCalled();
  });
});

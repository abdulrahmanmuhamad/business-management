import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';

const mocks = vi.hoisted(() => {
  const idle = () => vi.fn(async () => ({ status: 'idle' }));
  return {
    foundation: idle(), notification: idle(), voidSummary: idle(), posReminder: idle(), licenseReminder: idle(), guests: idle(), cash: vi.fn(async () => 0), enqueue: idle(),
    verificationEnqueue: idle(), verification: idle(), evidence: idle(),
    reconciliation: idle(), reporting: idle(), pnc: idle(), end: vi.fn(async () => {}),
    unresolved: vi.fn(async (): Promise<Record<string, number>> => ({}))
  };
});
vi.mock('@bm/database', () => ({
  createDatabasePool: () => ({ end: mocks.end }), databaseErrorCode: () => 'UNKNOWN',
  listenForWorkerWake: () => ({ listening: false, ensure: () => undefined, close: async () => undefined }),
  processOneFoundationDelivery: mocks.foundation, processOneNotificationEvent: mocks.notification,
  scheduleDueLicenseReminders: mocks.licenseReminder, licenseReminderDeliveryHealthy: async () => true,
  scheduleOneVoidSummary: mocks.voidSummary, scheduleOnePosReportReminder: mocks.posReminder, endDueGuests: mocks.guests, convertDueWeekendCash: mocks.cash, runCalendarAutocopy: vi.fn(async () => 0), runFuelAutoFill: vi.fn(async () => 0), closeTankComplianceMonths: vi.fn(async () => 0), closeForgottenClocks: vi.fn(async () => 0), countAutomaticShifts: vi.fn(async () => 0), processOneMonthCopy: vi.fn(async () => ({ status: 'idle' })), reportDeliveryChannels: vi.fn(async () => undefined), processOneEvidenceJobEnqueue: mocks.enqueue,
  processOneEvidenceVerificationJobEnqueue: mocks.verificationEnqueue,
  processOneEvidenceNoopJob: mocks.evidence, processOnePncReconciliation: mocks.reconciliation,
  processOneOperationalReport: mocks.reporting, notificationDispatchHealthy: async () => true, readWorkerUnresolvedFailures: mocks.unresolved,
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
    mocks.licenseReminder.mockReset(); mocks.licenseReminder.mockResolvedValue({ status: 'idle' });
    mocks.unresolved.mockReset(); mocks.unresolved.mockResolvedValue({});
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
  it('bounds a same-time license reminder backlog and still visits operations', async () => {
    mocks.licenseReminder.mockResolvedValue({ status: 'processed' });
    await current().poll();
    expect(mocks.licenseReminder).toHaveBeenCalledTimes(20);
    expect(mocks.reporting).toHaveBeenCalledTimes(1);
    expect(mocks.pnc).toHaveBeenCalledTimes(1);
  });
  it('yields a reminder backlog after half a second even before its batch is full', async () => {
    mocks.licenseReminder.mockImplementation(async () => { elapsed += 300; return { status: 'processed' }; });
    await current().poll();
    expect(mocks.licenseReminder).toHaveBeenCalledTimes(2);
    expect(mocks.reporting).toHaveBeenCalledTimes(1);
    expect(mocks.pnc).toHaveBeenCalledTimes(1);
  });
  it('yields between reports after one second without interrupting a claimed job', async () => {
    const pending = Array.from({ length: 16 }, () => ({ status: 'succeeded' }));
    mocks.reporting.mockImplementation(async () => { elapsed += 600; const next = pending.shift(); if (next === undefined) throw Error('No pending report'); return next; });
    await current().poll();
    expect(pending).toHaveLength(14);
    expect(mocks.reporting).toHaveBeenCalledTimes(2);
    expect(mocks.pnc).toHaveBeenCalledTimes(1);
  });
  // Post-#252 audit CP16 (migration 229): readiness reads the jobs still failed. Report A stays quarantined while report
  // B (same consumer) and other consumers succeed, and across a restart; it recovers only when A is resolved.
  async function listen(target: ReturnType<typeof createWorkerRuntime>) {
    await new Promise<void>(resolveListen => target.server.listen(0, '127.0.0.1', resolveListen));
    const address = target.server.address();
    if (address === null || typeof address === 'string') throw Error('No listener');
    return () => fetch(`http://127.0.0.1:${address.port}/ready`);
  }
  it('stays unready while report A is quarantined even when report B of the same consumer succeeds', async () => {
    const ready = await listen(current());
    mocks.unresolved.mockResolvedValue({ 'reporting-worker': 1 });
    mocks.reporting.mockResolvedValueOnce({ status: 'quarantined' });
    await current().poll();
    mocks.reporting.mockResolvedValueOnce({ status: 'succeeded' });
    mocks.evidence.mockResolvedValueOnce({ status: 'succeeded' });
    await current().poll(); await current().poll();
    const failed = await ready();
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({ database: 'ready', lastFailure: 'unresolved_jobs:reporting-worker=1' });
    // Resolved (retried successfully, or recorded as needing nothing more): ready again.
    mocks.unresolved.mockResolvedValue({});
    expect((await ready()).status).toBe(200);
  });
  it('keeps each consumer\'s unresolved jobs apart: resolving one leaves the other', async () => {
    const ready = await listen(current());
    mocks.unresolved.mockResolvedValue({ 'reporting-worker': 2, 'pnc-foundation-worker': 1 });
    expect(await (await ready()).json()).toMatchObject({ lastFailure: 'unresolved_jobs:pnc-foundation-worker=1,reporting-worker=2' });
    mocks.unresolved.mockResolvedValue({ 'reporting-worker': 1 });
    expect(await (await ready()).json()).toMatchObject({ lastFailure: 'unresolved_jobs:reporting-worker=1' });
  });
  it('remembers an unresolved job after a restart', async () => {
    mocks.unresolved.mockResolvedValue({ 'reporting-worker': 1 });
    await current().close();
    runtime = createWorkerRuntime({ enabled: true, databaseUrl: 'postgresql://synthetic@localhost/bm_test',
      privateObjectStorageRoot: resolve('.local/synthetic-report-fairness'), port: 3001, pollInterval: 60000 });
    const ready = await listen(current());
    expect((await ready()).status).toBe(503);
  });
  it('is unready when the failed jobs cannot be read', async () => {
    const ready = await listen(current());
    mocks.unresolved.mockRejectedValue(new Error('database down'));
    expect((await ready()).status).toBe(503);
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

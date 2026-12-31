import { processOneLicenseSms } from './license-sms.js';
import { createTelnyxSmsTransport } from '@bm/integrations';
import { processOnePncIngestionWork, syntheticPncAdapter } from './pnc-ingestion.js';
import { localPncImageAdapter } from './pnc-local-ocr.js';
import { claudePncImageAdapter } from './pnc-ai-reader.js';
import { claudePosReader } from './pos-ai-reader.js';
import { processOnePosReading } from './pos-reading.js';
import { claudeLicenseReader } from './license-reader.js';
import { processOneLicenseReading, processOneLicenseReminderDelivery } from './license-work.js';
import { claudeInvoiceReader, processOneFuelInvoiceReading } from './fuel-invoice-reader.js';
import { createServer } from "node:http";
import {
  createDatabasePool,
  databaseErrorCode,
  processOneEvidenceVerificationJobEnqueue,
  processOneEvidenceJobEnqueue,
  processOneEvidenceNoopJob,
  processOneFoundationDelivery,
  processOneNotificationEvent,
  scheduleOneVoidSummary,
  scheduleOnePosReportReminder,
  scheduleDueLicenseReminders,
  licenseReminderDeliveryHealthy,
  licenseSmsHealthy,
  endDueGuests,
  convertDueWeekendCash,
  runAuthHousekeeping,
  purgeExpiredMessages,
  listenForWorkerWake,
  runCalendarAutocopy,
  runFuelAutoFill,
  closeTankComplianceMonths,
  closeForgottenClocks, countAutomaticShifts,
  processOneMonthCopy,
  reportDeliveryChannels,
  notificationDispatchHealthy,
  processOnePncReconciliation,
  processOneOperationalReport,
  readWorkerUnresolvedFailures,
  withWorkerTransaction
} from "@bm/database";
import { quickbooksEndpoints,createLocalPrivateObjectStorage,createCaptureNotificationTransport,createNotificationTransport,createEmailNotificationTransport,createPushNotificationTransport } from "@bm/integrations";
import { processOneAccountantMail,processOneNotificationDispatch } from './notifications.js';
import type { WorkerConfig } from "./config.js";
import { processOneEvidenceVerificationWork } from "./evidence-verification.js";
import { saveDueFuelReconciliations } from "./fuel-reconciliation.js";
import { sendDueQuickbooks } from "./quickbooks.js";
import { processOneCustomerExport } from "./customer-exports.js";
import { processOneTankGaugeTunnelRead } from "./tank-gauge-tunnel.js";

export function createWorkerRuntime(config: WorkerConfig) {
  // Delivery failures retain QA-06 semantics; database recovery cannot clear them.
  // Post-#240 audit CP16: each consumer keeps its own failure. Only that consumer's later success clears it (the work
  // it failed was retried and settled, or superseded by newer work of the same kind); another consumer's success
  // does not. /ready reports the oldest retained failure.
  let notificationFailure: string | undefined;
  let licenseDeliveryFailure: string | undefined;
  let databaseFailure: string | undefined;
  let failureRevision = 0;
  let consecutiveFailures = 0;
  let retryAt = 0;
  let polling: Promise<void> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  let nextFuelCheck = 0;
  let nextCashCheck = 0;
  // Security review L3 (migration 277): expired sessions, one-time codes and rate-limit counters, removed hourly.
  let nextAuthHousekeeping = Date.now() + 5 * 60_000;
  let nextMessagePurge = Date.now() + 7 * 60_000;
  let nextAutocopyCheck = 0;
  let nextClockStopCheck = 0;
  let nextAutoClockCheck = 0;
  let nextMonthCopyCheck = 0;
  let nextChannelReport = 0;
  let nextLicenseReminderCheck = 0;
  let smsDelivery: Promise<unknown> | undefined;
  // Tank gauges through a secure tunnel (migration 265): read beside the poll, a few at a time (checked every 15 seconds).
  let tankReading: Promise<unknown> | undefined;
  let nextTankCheck = 0;
  // The fuel table filled from the gauge and register, and monthly tank compliance (migration 266).
  let nextFuelFillCheck = 0;
  let nextComplianceCheck = 0;
  // Quiet ticks in a row. A worker with nothing to do slows to one check a second so it does not keep the
  // database busy (owner, 17 Nov 2026: the app felt slow); any work brings it straight back to full speed.
  let quietTicks = 0;
  // Staging, 18 Nov 2026: one step (the void summary) failed on every poll for ten days and every step after it, PNC
  // receipts and photo checks included, never ran. An application error now stops only its own step; it is logged
  // at most once a minute per step and shown on /ready. Connection errors still stop the poll and back off.
  const stepFailures = new Map<string, number>();
  let stepFailure: string | undefined;
  async function isolated<T>(name: string, run: () => Promise<T>, idle: T): Promise<T> {
    try {
      const result = await run();
      if (stepFailures.delete(name) && stepFailure === name) stepFailure = [...stepFailures.keys()][0];
      return result;
    } catch (error) {
      const code = databaseErrorCode(error);
      if (!/^(BM\d{3}|P0\d{3}|22\d{3}|23\d{3}|40001|40P01)$/u.test(code)) throw error;
      if ((stepFailures.get(name) ?? 0) <= Date.now()) console.error(`BM worker step failed: ${name}`, { code });
      stepFailures.set(name, Date.now() + 60_000);
      stepFailure ??= name;
      return idle;
    }
  }
  const idle = { status: "idle" as const };
  const pool = config.enabled ? createDatabasePool(config.databaseUrl, () => failDatabase("pool_error")) : undefined;
  const evidenceStorage = config.enabled
    ? createLocalPrivateObjectStorage(config.privateObjectStorageRoot) : undefined;
  const notificationTransport=config.enabled&&config.notificationCapture?createCaptureNotificationTransport(config.notificationCapture):createNotificationTransport({
    ...(config.enabled&&config.notificationEmail?{email:createEmailNotificationTransport(config.notificationEmail)}:{}),
    ...(config.enabled&&config.notificationPush?{push:createPushNotificationTransport(config.notificationPush)}:{})
  });
  // License email has a separate opt-in; general notice delivery remains unchanged.
  const licenseReminderTransport=config.enabled&&config.licenseReminderEmail?createNotificationTransport({
    email:createEmailNotificationTransport(config.licenseReminderEmail),
    ...(config.notificationPush?{push:createPushNotificationTransport(config.notificationPush)}:{})
  }):notificationTransport;
  // The accountant's email: its own switch, else whatever local capture or notice email is configured.
  const accountantMailTransport=config.enabled&&config.accountantMail?createEmailNotificationTransport(config.accountantMail):notificationTransport;
  const smsTransport = config.licenseSms?.enabled ? createTelnyxSmsTransport(config.licenseSms) : undefined;
  const accountantMailOrigin=config.enabled&&config.accountantMail?config.accountantMail.origin:'';
  const localReader=config.enabled&&config.pncOcrPython&&config.pncOcrPackages?localPncImageAdapter({pythonExecutable:config.pncOcrPython,packagesDirectory:config.pncOcrPackages}):undefined;
  // Claude Haiku 5.5 reads receipts when a key is configured; the local reader is its backup.
  const pncAdapter=config.enabled&&config.pncClaudeApiKey?claudePncImageAdapter({apiKey:config.pncClaudeApiKey,...(localReader?{fallback:localReader}:{})})
    :localReader??(config.enabled&&config.pncSynthetic?syntheticPncAdapter:undefined);
  if(pncAdapter?.kind==='local_image')pncAdapter.warm?.();
  // POS day and till reports (migration 160) are read by Claude Haiku 5.5 when a key is configured. Without a key no
  // report is claimed, so nothing is marked as failed. A reading runs beside the poll loop so it never delays other work.
  const posReader=config.enabled&&config.pncClaudeApiKey?claudePosReader({apiKey:config.pncClaudeApiKey}):undefined;
  let posReading:Promise<unknown>|undefined;
  // Fuel delivery invoices (migration 169) are read the same way, with the same key.
  const invoiceReader=config.enabled&&config.pncClaudeApiKey?claudeInvoiceReader({apiKey:config.pncClaudeApiKey}):undefined;
  let invoiceReading:Promise<unknown>|undefined;
  const licenseReader=config.enabled&&config.pncClaudeApiKey?claudeLicenseReader({apiKey:config.pncClaudeApiKey}):undefined;
  let licenseReading:Promise<unknown>|undefined;
  let licenseDelivery:Promise<unknown>|undefined;
  let fuelSaving:Promise<unknown>|undefined;
  let customerExporting: Promise<unknown> | undefined;
  const customerExportStorage = config.enabled
    ? createLocalPrivateObjectStorage(config.privateObjectStorageRoot, { maximumByteSize: 50*1024*1024 }) : undefined;
  // QuickBooks (migration 172): closed months go to connected companies by themselves, checked every 10 minutes beside the loop.
  const quickbooksSecret=config.enabled?config.quickbooksSecret:undefined;
  const quickbooksUrls=quickbooksSecret!==undefined?quickbooksEndpoints(process.env):undefined;
  let quickbooksSending:Promise<unknown>|undefined, nextQuickbooksCheck=Date.now()+60_000;

  function failDatabase(reason: string, error?: unknown): void {
    // One outage counts once: errors that arrive while the worker is already waiting to retry (every idle connection
    // the outage dropped, a /ready probe, a reading that was in flight) don't lengthen the wait. Only a retry that
    // fails again doubles it. Before, a worker holding more idle connections waited longer after the same outage.
    const now = Date.now(), fresh = databaseFailure === undefined || now >= retryAt;
    databaseFailure = reason;
    failureRevision += 1;
    if (fresh) {
      consecutiveFailures += 1;
      retryAt = now + Math.min(60_000, Math.max(1000, config.pollInterval) * 2 ** Math.min(consecutiveFailures - 1, 6));
    }
    const delay = retryAt - now;
    // Idle errors are already logged at the pool; query failures need their own log.
    if (error !== undefined) console.error(`BM worker ${reason}`, { code: databaseErrorCode(error), retryInMs: delay });
  }
  function recoverDatabase(revision: number): void {
    // An older successful query cannot erase a newer asynchronous pool error.
    if (revision !== failureRevision) return;
    const recovered = databaseFailure !== undefined;
    if (recovered) console.info("BM worker database recovered");
    databaseFailure = undefined;
    consecutiveFailures = 0;
    retryAt = 0;
    if (recovered && polling === undefined) schedule();
  }
  // Review M3 (20 Dec 2026): about 20 database steps run per check. Busy: every pollInterval. After 8 quiet checks:
  // once a second. After 40 quiet checks (about half a minute): every idlePollMax (default 5 s). New work committed
  // to the outbox or job queue wakes the worker at once (migration 278), so slowing down costs no latency.
  function nextDelay(): number {
    if (quietTicks >= 40 && wakeListener?.listening === true) return Math.max(config.pollInterval, config.idlePollMax ?? 5000);
    if (quietTicks >= 8) return Math.max(config.pollInterval, 1000);
    return config.pollInterval;
  }
  function schedule(): void {
    clearTimeout(timer);
    if (stopped || !config.enabled) return;
    timer = setTimeout(() => void poll(), Math.max(nextDelay(), retryAt - Date.now()));
    timer.unref();
  }
  // A wake while a check is running needs no action: the next check is scheduled when it ends, and quietTicks reset
  // makes that one prompt. The listener (re)connects only after a check that reached the database (see consume), so
  // it never adds connection attempts during an outage.
  function wake(): void {
    if (stopped || !config.enabled) return;
    quietTicks = 0;
    if (polling === undefined && Date.now() >= retryAt) schedule();
  }
  const wakeListener = config.enabled ? listenForWorkerWake(config.databaseUrl, wake) : undefined;

  async function consume(): Promise<void> {
    if (!config.enabled || pool === undefined) return;
    const revision = failureRevision;
    try {
      const foundation = await isolated("foundation", () => processOneFoundationDelivery(pool), idle);
      const notification = await isolated("notification", () => processOneNotificationEvent(pool), idle);
      await isolated("void_summary", () => scheduleOneVoidSummary(pool), idle);
      await isolated("pos_reminders", () => scheduleOnePosReportReminder(pool), idle);
      // License schedules use the location's local calendar and insert each occasion once. They run without any
      // external channel configured so in-app reminders still arrive while every user is signed out.
      if (Date.now() >= nextLicenseReminderCheck) {
        const started = performance.now(); let processed = 0;
        // Most licenses share a 9 AM reminder. Drain a bounded batch and revisit backlog after one second,
        // yielding between batches to operational work instead of delaying the hundredth license for an hour.
        for (let count = 0; count < 20 && !stopped; count++) {
          const result = await isolated<Awaited<ReturnType<typeof scheduleDueLicenseReminders>>>("license_reminders", () => scheduleDueLicenseReminders(pool), idle);
          if (result.status !== 'processed') break;
          processed++;
          if (performance.now() - started >= 500) break;
        }
        nextLicenseReminderCheck = Date.now() + (processed > 0 ? 1000 : 30_000);
      }
      // Guest employees whose end time has passed lose their access.
      await isolated("guests", () => endDueGuests(pool), undefined);
      // Documents: last month's fuel table, saved once and again when it changes (checked every 10 minutes).
      // Audit (month-end worker bound): this used to build every due month's PDF and Excel inside the poll, so the first
      // month-end could hold up notices, POS readings and everything else. It now runs beside the poll, a few months
      // at a time, and the next check picks up the rest.
      if (evidenceStorage !== undefined && Date.now() >= nextFuelCheck && fuelSaving === undefined && !stopped) {
        nextFuelCheck = Date.now() + 10 * 60_000;
        fuelSaving = saveDueFuelReconciliations(pool, evidenceStorage, undefined, 4).then((saved) => {
          if (saved >= 4) nextFuelCheck = Date.now() + 30_000;
        }).catch((error: unknown) =>
          console.error("BM worker fuel reconciliation failed", { code: databaseErrorCode(error) })).finally(() => { fuelSaving = undefined; });
      }
      // Cash reconciliation: weekend money still on hand on Monday at 9 PM joins Monday's PNC (checked every 2 minutes).
      if (Date.now() >= nextCashCheck) {
        nextCashCheck = Date.now() + 2 * 60_000;
        await convertDueWeekendCash(pool).catch((error: unknown) =>
          console.error("BM worker weekend cash conversion failed", { code: databaseErrorCode(error) }));
      }
      // Sign-in housekeeping: a bounded batch per run, the next batch a minute later while a backlog remains.
      if (Date.now() >= nextAuthHousekeeping) {
        nextAuthHousekeeping = Date.now() + 60 * 60_000;
        await runAuthHousekeeping(pool).then((result) => {
          if (result.more) nextAuthHousekeeping = Date.now() + 60_000;
        }).catch((error: unknown) =>
          console.error("BM worker sign-in housekeeping failed", { code: databaseErrorCode(error) }));
      }
      // Messages past their time (chat one year, announcements three) and photos never sent, a small batch at a time.
      if (Date.now() >= nextMessagePurge) {
        nextMessagePurge = Date.now() + 60 * 60_000;
        await purgeExpiredMessages(pool).then((result) => {
          if (result.more) nextMessagePurge = Date.now() + 30_000;
        }).catch((error: unknown) =>
          console.error("BM worker message purge failed", { code: databaseErrorCode(error) }));
      }
      // Schedule: from Friday, an empty coming week is filled from last week and published (checked every 10 minutes).
      if (Date.now() >= nextAutocopyCheck) {
        nextAutocopyCheck = Date.now() + 10 * 60_000;
        await runCalendarAutocopy(pool).catch((error: unknown) =>
          console.error("BM worker schedule autocopy failed", { code: databaseErrorCode(error) }));
      }
      if (tankReading === undefined && !stopped && Date.now() >= nextTankCheck) {
        nextTankCheck = Date.now() + 15_000;
        const network = process.env.BM_TANK_TUNNEL_NETWORK ?? '10.88.0.0/16';
        tankReading = (async () => {
          for (let count = 0; count < 5 && !stopped; count++) {
            const read = await processOneTankGaugeTunnelRead(pool, { network });
            if (read.status === 'idle') break;
          }
        })().catch((error: unknown) => console.error("BM worker tank gauge read failed", { code: databaseErrorCode(error) }))
          .finally(() => { tankReading = undefined; });
      }
      if (Date.now() >= nextFuelFillCheck) {
        nextFuelFillCheck = Date.now() + 5 * 60_000;
        await runFuelAutoFill(pool, 20).catch((error: unknown) => console.error("BM worker fuel table fill failed", { code: databaseErrorCode(error) }));
      }
      if (Date.now() >= nextComplianceCheck) {
        nextComplianceCheck = Date.now() + 30 * 60_000;
        await closeTankComplianceMonths(pool).catch((error: unknown) => console.error("BM worker tank compliance failed", { code: databaseErrorCode(error) }));
      }
      // Closed months (migration 194, audit FIN-D): keep a frozen copy of each month as it closes (checked every
      // 2 minutes, at most four copies per check; the next check takes the rest).
      if (config.enabled && Date.now() >= nextMonthCopyCheck) {
        nextMonthCopyCheck = Date.now() + 2 * 60_000;
        for (let count = 0; count < 4 && !stopped; count++) {
          const copied = await processOneMonthCopy(pool).catch((error: unknown) => {
            console.error("BM worker month copy failed", { code: databaseErrorCode(error) }); return { status: "idle" as const }; });
          if (copied.status === "idle") break;
        }
      }
      // Clocks: one hour after a shift ends, a forgotten clock is closed at the planned end and the time is saved (every 5 minutes).
      if (Date.now() >= nextClockStopCheck) {
        nextClockStopCheck = Date.now() + 5 * 60_000;
        await closeForgottenClocks(pool).catch((error: unknown) =>
          console.error("BM worker clock autostop failed", { code: databaseErrorCode(error) }));
      }
      // Automatic clock in and out (owner, 31 Dec 2026): a shift that ended becomes a time record (every minute).
      if (Date.now() >= nextAutoClockCheck) {
        nextAutoClockCheck = Date.now() + 60_000;
        await countAutomaticShifts(pool).catch((error: unknown) =>
          console.error("BM worker automatic clock failed", { code: databaseErrorCode(error) }));
      }
      // Owner, 23 Nov 2026 (Codex NTF-04): say which channels this worker can really send, so settings offer only
      // those (every 5 minutes; settings trust a report for 15).
      if (config.enabled && Date.now() >= nextChannelReport) {
        nextChannelReport = Date.now() + 5 * 60_000;
        const testChannels = ['test', 'ci'].includes(process.env.BM_ENV ?? '') ? (process.env.NOTIFICATION_TEST_CHANNELS ?? '').split(',') : [];
        await reportDeliveryChannels(pool, {
          noticeEmail: config.notificationEmail !== undefined || testChannels.includes('email'),
          noticePush: config.notificationPush !== undefined || testChannels.includes('push'),
          accountantEmail: config.accountantMail !== undefined || testChannels.includes('accountant_email')
        }).catch((error: unknown) => console.error("BM worker channel report failed", { code: databaseErrorCode(error) }));
      }
      const deliveryEnabled=config.enabled&&(config.notificationCapture!==undefined||config.notificationEmail!==undefined||config.notificationPush!==undefined);
      const licenseDeliveryEnabled=deliveryEnabled||config.licenseReminderEmail!==undefined;
      // Network sends run beside the loop. An unavailable email/push provider cannot delay operational jobs.
      if (licenseDeliveryEnabled && licenseDelivery === undefined && !stopped) {
        licenseDelivery = isolated("license_delivery", () => processOneLicenseReminderDelivery(pool, licenseReminderTransport, process.env.APP_ORIGIN ?? ''), idle)
          .catch((error: unknown) => { failDatabase("license_delivery_failed", error); return idle; })
          .finally(() => { licenseDelivery = undefined; });
      }
      if (smsTransport !== undefined && smsDelivery === undefined && !stopped) {
        smsDelivery = isolated("license_sms", () => processOneLicenseSms(pool, smsTransport, process.env.APP_ORIGIN ?? ''), idle)
          .catch((error: unknown) => { failDatabase("license_sms_failed", error); return idle; })
          .finally(() => { smsDelivery = undefined; });
      }
      const dispatch = deliveryEnabled?await isolated("notification_dispatch", () => processOneNotificationDispatch(pool,notificationTransport), {status:'idle'} as Awaited<ReturnType<typeof processOneNotificationDispatch>>):{status:'idle'};
      if(deliveryEnabled||config.accountantMail!==undefined)await isolated("accountant_mail", () => processOneAccountantMail(pool,accountantMailTransport,accountantMailOrigin), {status:'idle'} as Awaited<ReturnType<typeof processOneAccountantMail>>);
      const notificationHealthy=!deliveryEnabled||await notificationDispatchHealthy(pool);
      const licenseHealthy=(!licenseDeliveryEnabled||await licenseReminderDeliveryHealthy(pool))
        && (!config.licenseSms?.enabled||await licenseSmsHealthy(pool));
      licenseDeliveryFailure = licenseHealthy ? undefined : 'license_delivery_unavailable';
      const enqueue = await isolated("evidence_enqueue", () => processOneEvidenceJobEnqueue(pool), idle as Awaited<ReturnType<typeof processOneEvidenceJobEnqueue>>);
      const verificationEnqueue = await isolated("verification_enqueue", () => processOneEvidenceVerificationJobEnqueue(pool), idle as Awaited<ReturnType<typeof processOneEvidenceVerificationJobEnqueue>>);
      const verification = evidenceStorage === undefined
        ? { status: "idle" as const }
        : await isolated("evidence_verification", () => processOneEvidenceVerificationWork(pool, evidenceStorage), idle as Awaited<ReturnType<typeof processOneEvidenceVerificationWork>>);
      const evidence = await isolated("evidence", () => processOneEvidenceNoopJob(pool), idle as Awaited<ReturnType<typeof processOneEvidenceNoopJob>>);
      const reconciliation = await isolated("pnc_reconciliation", () => processOnePncReconciliation(pool), idle as Awaited<ReturnType<typeof processOnePncReconciliation>>);
      const reportingResults: Awaited<ReturnType<typeof processOneOperationalReport>>[] = [];
      const reportingStarted = performance.now();
      // Drain cheap reports without adding a poll delay after every claim.
      // Each job keeps its existing independent transaction/lease. Yield after
      // eight jobs or one second between jobs so other consumers remain fair.
      for (let count = 0; count < 8 && !stopped; count++) {
        const result = await isolated("reports", () => processOneOperationalReport(pool), idle as Awaited<ReturnType<typeof processOneOperationalReport>>);
        reportingResults.push(result);
        if (result.status !== 'succeeded' || performance.now() - reportingStarted >= 1000) break;
      }
      const pncResults:Awaited<ReturnType<typeof processOnePncIngestionWork>>[]=[];
      const pncStarted=Date.now();
      // Bound cheap backlog draining; each job still claims/settles independently.
      // Stop between jobs after ten seconds; a single image retains its 20s bound.
      for(let count=0;count<8&&!stopped;count++){
        const result=await isolated("pnc_receipts",()=>processOnePncIngestionWork(pool,pncAdapter,evidenceStorage),idle as Awaited<ReturnType<typeof processOnePncIngestionWork>>);
        pncResults.push(result);
        if(pncAdapter?.kind==='local_image')pncAdapter.warm?.();
        if(result.status==='idle'||Date.now()-pncStarted>=10000)break;
      }
      if(posReader!==undefined&&evidenceStorage!==undefined&&posReading===undefined&&!stopped){
        // Audit OPS-WORKER-01: a detached reading that fails on a lost connection goes to the normal database back-off
        // instead of escaping as an unhandled rejection (the reading's own lease lets it be claimed again).
        posReading=isolated("pos_reports",()=>processOnePosReading(pool,posReader,evidenceStorage),idle)
          .catch((error:unknown)=>{failDatabase("pos_reading_failed",error);return idle;}).finally(()=>{posReading=undefined;});
      }
      if(licenseReader!==undefined&&evidenceStorage!==undefined&&licenseReading===undefined&&!stopped){
        licenseReading=isolated("licenses",()=>processOneLicenseReading(pool,licenseReader,evidenceStorage),idle)
          .catch((error:unknown)=>{failDatabase("license_reading_failed",error);return idle;}).finally(()=>{licenseReading=undefined;});
      }
      if(quickbooksSecret!==undefined&&quickbooksUrls!==undefined&&quickbooksSending===undefined&&!stopped&&Date.now()>=nextQuickbooksCheck){
        nextQuickbooksCheck=Date.now()+10*60_000;
        quickbooksSending=sendDueQuickbooks(pool,quickbooksSecret,quickbooksUrls).catch((error:unknown)=>
          console.error("BM worker QuickBooks check failed",{code:databaseErrorCode(error)})).finally(()=>{quickbooksSending=undefined;});
      }
      if(invoiceReader!==undefined&&evidenceStorage!==undefined&&invoiceReading===undefined&&!stopped){
        invoiceReading=isolated("fuel_invoices",()=>processOneFuelInvoiceReading(pool,invoiceReader,evidenceStorage),idle)
          .catch((error:unknown)=>{failDatabase("fuel_invoice_reading_failed",error);return idle;}).finally(()=>{invoiceReading=undefined;});
      }
      if (config.enabled && customerExportStorage!==undefined && customerExporting===undefined && !stopped) {
        // Capture/package beside the poll loop. Shared database leases bound
        // exports across replicas; normal clocks, entries and jobs keep polling.
        customerExporting=isolated("customer_exports",()=>processOneCustomerExport(pool,customerExportStorage,config.privateObjectStorageRoot,{
          ...(config.customerExportMaximumBytes===undefined?{}:{maximumBytes:config.customerExportMaximumBytes}),
          ...(config.customerExportMinimumFreeBytes===undefined?{}:{minimumFreeBytes:config.customerExportMinimumFreeBytes}),
          release:process.env.BM_RELEASE_SHA??process.env.RENDER_GIT_COMMIT??"unknown"
        }),idle).catch((error:unknown)=>{failDatabase("customer_export_failed",error);return idle;}).finally(()=>{customerExporting=undefined;});
      }
      const busy = [foundation, notification, dispatch, enqueue, verificationEnqueue, verification, evidence, reconciliation, ...reportingResults, ...pncResults]
        .some((result) => (result as { status?: unknown }).status !== "idle");
      quietTicks = busy ? 0 : quietTicks + 1;
      recoverDatabase(revision);
      if (revision === failureRevision) wakeListener?.ensure();
      const outcomes: [string, unknown][] = [["foundation", foundation.status], ["evidence_enqueue", enqueue.status], ["verification_enqueue", verificationEnqueue.status],
        ["evidence_verification", verification.status], ["evidence", evidence.status], ["pnc_reconciliation", reconciliation.status],
        ...reportingResults.map((result): [string, unknown] => ["reports", result.status]), ...pncResults.map((result): [string, unknown] => ["pnc_receipts", result.status])];
      // Post-#252 audit CP16: a failed result is noted for the log only; readiness reads the jobs still failed (/ready).
      for (const [consumer, status] of outcomes) {
        if (status === "retryable" || status === "quarantined") console.error("BM worker job failed", { consumer, status });
      }
      // Notification work cannot erase another consumer's retained failure.
      if (!notificationHealthy || ['unknown','unconfigured'].includes(dispatch.status)) notificationFailure='notification_delivery_unavailable';
      else if(notification.status==='retryable'||notification.status==='quarantined')notificationFailure=notification.status;
      else if(notification.status==='processed')notificationFailure=undefined;
    } catch (error) {
      failDatabase("poll_failed", error);
    }
  }
  function poll(): Promise<void> {
    if (stopped || !config.enabled) return Promise.resolve();
    if (polling !== undefined) return polling;
    if (Date.now() < retryAt) { schedule(); return Promise.resolve(); }
    clearTimeout(timer);
    polling = consume().finally(() => { polling = undefined; schedule(); });
    return polling;
  }
  schedule();

  const server = createServer(async (request, response) => {
    response.setHeader("content-type", "application/json; charset=utf-8");
    if (request.url === "/health") {
      response.statusCode = 200;
      response.end(JSON.stringify({ service: "worker", status: "alive" }));
      return;
    }
    if (request.url === "/ready") {
      let databaseReady = false;
      if (config.enabled && pool !== undefined) {
        const revision = failureRevision;
        try {
          databaseReady = await withWorkerTransaction(pool, async (client) =>
            (await client.query("SELECT 1 AS ready")).rows[0] !== undefined
          );
          recoverDatabase(revision);
        } catch (error) { failDatabase("readiness_failed", error); }
      }
      // Post-#252 audit CP16 (migration 229): the jobs still failed, from the database, not the last result of a consumer.
      let lastFailure: string | undefined;
      if (config.enabled && pool !== undefined && databaseReady) {
        try {
          const unresolved = Object.entries(await readWorkerUnresolvedFailures(pool)).filter(([, n]) => n > 0).sort(([a], [b]) => a.localeCompare(b));
          lastFailure = unresolved.length === 0 ? undefined : `unresolved_jobs:${unresolved.map(([consumer, n]) => `${consumer}=${n}`).join(",")}`;
        } catch (error) { failDatabase("readiness_failed", error); databaseReady = false; }
      }
      const ready = config.enabled && !stopped && databaseReady && databaseFailure === undefined && lastFailure === undefined && notificationFailure === undefined && licenseDeliveryFailure === undefined && stepFailure === undefined;
      response.statusCode = ready ? 200 : 503;
      response.end(JSON.stringify({
        service: "worker",
        status: !config.enabled ? "disabled" : ready ? "ready" : "unavailable",
        processing: !config.enabled ? "disabled" : ready ? "ready" : "unavailable",
        database: !config.enabled ? "not_checked" : databaseReady ? "ready" : "unavailable",
        lastFailure: databaseFailure ?? lastFailure ?? notificationFailure ?? licenseDeliveryFailure ?? (stepFailure ? `step_failed:${stepFailure}` : null)
      }));
      return;
    }
    response.statusCode = 404;
    response.end(JSON.stringify({ error: "not_found" }));
  });

  async function close(): Promise<void> {
    stopped = true;
    clearTimeout(timer);
    await wakeListener?.close();
    await polling;
    await posReading;
    await invoiceReading;
    await licenseReading;
    await licenseDelivery;
    await smsDelivery;
    await tankReading;
    await fuelSaving;
    await quickbooksSending;
    await customerExporting;
    if(pncAdapter?.kind==='local_image')await pncAdapter.close?.();
    if (server.listening) {
      await new Promise<void>((resolveClose, rejectClose) => {
        server.close((error) => { if (error) rejectClose(error); else resolveClose(); });
      });
    }
    await pool?.end();
  }
  return { server, poll, close };
}

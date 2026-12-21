import { isAbsolute } from "node:path";
import type { TelnyxSmsConfig } from "@bm/integrations";

export type WorkerConfig = {
  readonly port: number;
  readonly pollInterval: number;
  /** Review M3: the slowest idle check, used only while the wake signal (migration 278) is listening. */
  readonly idlePollMax?: number;
  readonly licenseSms?: TelnyxSmsConfig;
  readonly customerExportMaximumBytes?: bigint;
  readonly customerExportMinimumFreeBytes?: bigint;
} & (
  | { readonly enabled: false }
  | { readonly enabled: true; readonly databaseUrl: string; readonly privateObjectStorageRoot: string; readonly pncClaudeApiKey?: string; readonly notificationCapture?:{readonly mode:string;readonly directory:string}; readonly notificationEmail?:{readonly from:string;readonly apiKey:string}; readonly licenseReminderEmail?:{readonly from:string;readonly apiKey:string}; readonly accountantMail?:{readonly from:string;readonly apiKey:string;readonly origin:string}; readonly notificationPush?:{readonly publicKey:string;readonly privateKey:string;readonly subject:string;readonly origins:readonly string[]}; readonly pncSynthetic?:true; readonly pncOcrPython?:string; readonly pncOcrPackages?:string; readonly quickbooksSecret?:string }
);

export function parseWorkerConfig(env: Readonly<Record<string, string | undefined>>): WorkerConfig {
  if (env.WORKER_ENABLED !== "true" && env.WORKER_ENABLED !== "false") {
    throw new Error("WORKER_ENABLED must explicitly be true or false.");
  }
  function integer(name: string, fallback: string, maximum: number): number {
    const value = env[name] ?? fallback;
    if (!/^\d+$/u.test(value) || Number(value) < 1 || Number(value) > maximum) {
      throw new Error(`${name} must be an integer between 1 and ${maximum}.`);
    }
    return Number(value);
  }
  const common = {
    port: integer("WORKER_PORT", "3001", 65535),
    pollInterval: integer("WORKER_POLL_INTERVAL_MS", "250", 60000),
    idlePollMax: integer("WORKER_IDLE_POLL_MAX_MS", "5000", 60000)
  };
  if (env.WORKER_ENABLED === "false") return { ...common, enabled: false };
  const databaseUrl = env.WORKER_DATABASE_URL;
  try {
    if (databaseUrl === undefined || !["postgres:", "postgresql:"].includes(new URL(databaseUrl).protocol)) {
      throw new Error("invalid database URL");
    }
  } catch {
    throw new Error("WORKER_DATABASE_URL must be a PostgreSQL URL when WORKER_ENABLED=true.");
  }
  const privateObjectStorageRoot = env.PRIVATE_OBJECT_STORAGE_ROOT;
  if (privateObjectStorageRoot === undefined || !isAbsolute(privateObjectStorageRoot)) {
    throw new Error("PRIVATE_OBJECT_STORAGE_ROOT must be an absolute path when WORKER_ENABLED=true.");
  }
  const exportLimits: { customerExportMaximumBytes?:bigint; customerExportMinimumFreeBytes?:bigint } = {};
  for (const [name,field,minimum] of [["BM_CUSTOMER_EXPORT_MAX_ARTIFACT_BYTES","customerExportMaximumBytes",1n],
    ["CUSTOMER_EXPORT_MINIMUM_FREE_BYTES","customerExportMinimumFreeBytes",0n]] as const) {
    const supplied = env[name];
    if (supplied === undefined) continue;
    if (!/^(0|[1-9][0-9]{0,12})$/u.test(supplied) || BigInt(supplied)<minimum || BigInt(supplied)>1_099_511_627_776n) {
      throw new Error(`${name} must be an exact byte count within the supported configuration bounds.`);
    }
    exportLimits[field] = BigInt(supplied);
  }
  if(env.PNC_SYNTHETIC !== undefined && env.PNC_SYNTHETIC !== 'false' &&
 (env.PNC_SYNTHETIC !== 'true' || !['development','test','ci'].includes(env.BM_ENV ?? '')))throw new Error('PNC_SYNTHETIC requires an explicit local/test environment.');
 if((env.PNC_OCR_PYTHON===undefined)!==(env.PNC_OCR_PACKAGES===undefined)||env.PNC_OCR_PYTHON!==undefined&&(!isAbsolute(env.PNC_OCR_PYTHON)||!isAbsolute(env.PNC_OCR_PACKAGES??'')||env.PNC_SYNTHETIC==='true'))throw Error('PNC OCR requires absolute local Python/package paths and cannot use synthetic mode.');
 if(['staging','production'].includes(env.BM_ENV??'')&&(env.PNC_OCR_PYTHON!=='/usr/local/bin/python3.12'||env.PNC_OCR_PACKAGES!=='/opt/pnc-ocr/packages'))throw Error('PNC OCR requires the packaged container Python and package paths.');
 if(env.NOTIFICATION_CAPTURE_ROOT&&(!['development','test','ci'].includes(env.BM_ENV??'')||!isAbsolute(env.NOTIFICATION_CAPTURE_ROOT)))throw Error('Notification capture requires a local environment and absolute path.');
 if(env.NOTIFICATION_EXTERNAL_ENABLED!==undefined&&!['true','false'].includes(env.NOTIFICATION_EXTERNAL_ENABLED))throw Error('Invalid notification transport mode.');
 if(env.NOTIFICATION_EXTERNAL_ENABLED==='true'&&(env.NOTIFICATION_CAPTURE_ROOT||!['staging','production'].includes(env.BM_ENV??'')))throw Error('External notification delivery requires separately approved staging/production configuration.');
 const notificationEmail=env.NOTIFICATION_EXTERNAL_ENABLED==='true'&&env.NOTIFICATION_EMAIL_FROM&&env.RESEND_API_KEY?{from:env.NOTIFICATION_EMAIL_FROM,apiKey:env.RESEND_API_KEY}:undefined;
 // A license's explicit email choice must not enable unrelated operational emails.
 if(env.LICENSE_REMINDER_EMAIL_ENABLED!==undefined&&!['true','false'].includes(env.LICENSE_REMINDER_EMAIL_ENABLED))throw Error('Invalid license reminder email mode.');
 if(env.LICENSE_REMINDER_EMAIL_ENABLED==='true'&&(env.NOTIFICATION_CAPTURE_ROOT||!['staging','production'].includes(env.BM_ENV??'')||!env.LICENSE_REMINDER_EMAIL_FROM?.trim()||!env.RESEND_API_KEY?.trim()||!/^https:\/\/[a-z0-9.-]+$/u.test(env.APP_ORIGIN??'')))throw Error('License reminder email requires staging/production, a sender, the email key and the https app origin.');
 const licenseReminderEmail=env.LICENSE_REMINDER_EMAIL_ENABLED==='true'?{from:env.LICENSE_REMINDER_EMAIL_FROM??'',apiKey:env.RESEND_API_KEY??''}:undefined;
 const pushValues=[env.NOTIFICATION_PUSH_PUBLIC_KEY,env.NOTIFICATION_PUSH_PRIVATE_KEY,env.NOTIFICATION_PUSH_SUBJECT,env.NOTIFICATION_PUSH_ORIGINS];
 if(env.NOTIFICATION_EXTERNAL_ENABLED==='true'&&pushValues.some(Boolean)&&!pushValues.every(Boolean))throw Error('Incomplete notification push configuration.');
 const notificationPush=env.NOTIFICATION_EXTERNAL_ENABLED==='true'&&pushValues.every(Boolean)?{publicKey:(pushValues[0]??''),privateKey:(pushValues[1]??''),subject:(pushValues[2]??''),origins:(pushValues[3]??'').split(',')}:undefined;
 // Owner, 19 Nov 2026: the accountant's closed-month email is sent on its own switch, so the other notice emails stay off.
 if(env.ACCOUNTANT_MAIL_ENABLED!==undefined&&!['true','false'].includes(env.ACCOUNTANT_MAIL_ENABLED))throw Error('Invalid accountant mail mode.');
 if(env.ACCOUNTANT_MAIL_ENABLED==='true'&&(!['staging','production'].includes(env.BM_ENV??'')||!env.ACCOUNTANT_MAIL_FROM?.trim()||!env.RESEND_API_KEY?.trim()||!/^https:\/\/[a-z0-9.-]+$/u.test(env.APP_ORIGIN??'')))throw Error('Accountant mail requires staging/production, a sender, the email key and the https app origin.');
 const accountantMail=env.ACCOUNTANT_MAIL_ENABLED==='true'?{from:env.ACCOUNTANT_MAIL_FROM??'',apiKey:env.RESEND_API_KEY??'',origin:env.APP_ORIGIN??''}:undefined;
 // Owner, 17 Nov 2026: PNC receipts are read by Claude Haiku 5.5 when this key is set; the local reader stays as backup.
 // A badly pasted key must not stop the worker: it is ignored (with a warning) and the local reader is used.
 const suppliedKey=env.ANTHROPIC_API_KEY?.trim().replace(/^(['"])(.*)\1$/u,'$2')||undefined;
 // Console keys start with sk-ant- (legacy sk-ant-api03-, personal sk-ant-usr-, service account keys).
 const pncClaudeApiKey=suppliedKey!==undefined&&/^sk-ant-[A-Za-z0-9_-]{20,300}$/u.test(suppliedKey)?suppliedKey:undefined;
 if(suppliedKey!==undefined&&pncClaudeApiKey===undefined)console.warn('BM worker ANTHROPIC_API_KEY is not a valid Anthropic API key; PNC receipts use the local reader.');
 // Owner, 21 Nov 2026: QuickBooks tokens are encrypted with the web app's secret (given to the worker under its own name).
 const quickbooksSecret=env.QUICKBOOKS_KEY_SECRET?.trim()||undefined;
 if(quickbooksSecret!==undefined&&quickbooksSecret.length<16)throw Error('QUICKBOOKS_KEY_SECRET is too short.');
 // This module is also executed by pre-build environment checks. Keep its runtime
 // dependencies limited to Node built-ins; the SMS adapter is loaded only by runtime.ts.
 // The web/worker equivalence test guards these shared deployment requirements.
 for (const name of ['LICENSE_SMS_ENABLED', 'TELNYX_REGISTRATION_APPROVED']) {
   if (env[name] !== undefined && !['true', 'false'].includes(env[name] ?? '')) throw Error('Invalid SMS delivery mode.');
 }
 let licenseSms: TelnyxSmsConfig = { enabled: false };
 if (env.LICENSE_SMS_ENABLED === 'true') {
   const allowedRecipients = env.LICENSE_SMS_ALLOWED_RECIPIENTS?.split(',').map(x => x.trim()).filter(Boolean);
   const phone = (value: string | undefined) => /^\+1[2-9][0-9]{2}[2-9][0-9]{6}$/u.test(value ?? '');
   if (!['staging', 'production'].includes(env.BM_ENV ?? '') || env.TELNYX_REGISTRATION_APPROVED !== 'true'
     || !/^https:\/\/[a-z0-9.-]+$/u.test(env.APP_ORIGIN ?? '') || !env.TELNYX_API_KEY?.trim()
     || !phone(env.TELNYX_FROM_NUMBER) || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u.test(env.TELNYX_MESSAGING_PROFILE_ID ?? '')
     || !/^[A-Za-z0-9+/]{43}=$/u.test(env.TELNYX_PUBLIC_KEY ?? '')
     || env.TELNYX_KEYWORDS_CONFIGURED !== 'true' || !env.SMS_BUSINESS_LEGAL_NAME?.trim()
     || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(env.SMS_SUPPORT_EMAIL ?? '')
     || env.BM_ENV === 'staging' && !allowedRecipients?.length || allowedRecipients?.some(x => !phone(x))) {
     throw Error('SMS requires approved registration, complete private server configuration and a staging recipient allowlist.');
   }
   licenseSms = { enabled: true, registrationApproved: true, apiKey: env.TELNYX_API_KEY,
     from: env.TELNYX_FROM_NUMBER ?? '', messagingProfileId: env.TELNYX_MESSAGING_PROFILE_ID ?? '',
     callbackUrl: `${env.APP_ORIGIN}/api/v1/webhooks/telnyx`, ...(allowedRecipients === undefined ? {} : { allowedRecipients }) };
 }
 return { ...common, ...exportLimits, ...(licenseSms.enabled ? { licenseSms } : {}), enabled: true, databaseUrl,...(quickbooksSecret?{quickbooksSecret}:{}), privateObjectStorageRoot, ...(pncClaudeApiKey?{pncClaudeApiKey}:{}), ...(notificationEmail?{notificationEmail}:{}),...(licenseReminderEmail?{licenseReminderEmail}:{}),...(accountantMail?{accountantMail}:{}),...(notificationPush?{notificationPush}:{}),...(env.NOTIFICATION_CAPTURE_ROOT?{notificationCapture:{mode:(env.BM_ENV??''),directory:env.NOTIFICATION_CAPTURE_ROOT}}:{}), ...(env.PNC_SYNTHETIC==='true'?{pncSynthetic:true as const}:{}),...(env.PNC_OCR_PYTHON&&env.PNC_OCR_PACKAGES?{pncOcrPython:env.PNC_OCR_PYTHON,pncOcrPackages:env.PNC_OCR_PACKAGES}:{}) };
}

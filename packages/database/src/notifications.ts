import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from './pool.js';

/**
 * Every notice type the database accepts (notification_inbox_kind_check, migration 178), in one checked list
 * (Codex NTF-06). tests/integration/notification-kinds.test.ts fails when the database and this list differ.
 * A type the app does not know yet (a newer server during a rolling release) still shows with its title.
 */
export const NOTIFICATION_KINDS = [
  'correction', 'report_revision', 'pnc_issue', 'fuel_issue', 'advance', 'void_summary', 'source_failure',
  'schedule_change', 'import', 'owner_confirmation', 'report_replaced', 'pos_report_due', 'pos_report_missing',
  'cash_over_limit', 'fuel_variance', 'pnc_receipt_check', 'schedule_autocopy',
  'clock_autostop', 'clock_autostop_team', 'clock_forced', 'pos_flag', 'pos_till_alert', 'fuel_invoice_missing', 'pos_rescan'
] as const;
export type NotificationKind = typeof NOTIFICATION_KINDS[number];
export const isNotificationKind = (value: string): value is NotificationKind => (NOTIFICATION_KINDS as readonly string[]).includes(value);
export interface PersonalNotification {
  readonly id:string; readonly created_at:string; readonly kind:NotificationKind;
  readonly title:string; readonly read:boolean; readonly target_id:string;
}
export interface NotificationDetail extends PersonalNotification {
  readonly href:string|null;
  readonly summary?:{readonly business_date:string;readonly version:number;readonly timezone:string;readonly ends_at:string;readonly configuration_version:number;
    readonly state:'missing_report'|'not_recorded'|'recorded';readonly void_total:{readonly currency:string;readonly minor_units:string}|null};
}
export interface NotificationPreferences {readonly version:number;readonly push_opt_in:boolean;readonly email_fallback:boolean}
export interface NotificationPage {
  readonly items:readonly PersonalNotification[];readonly next_id:string|null;readonly snapshot:string;
  readonly unread_count:number;readonly unread_capped:boolean;
}
async function application<T>(pool:DatabasePool,sql:string,values:readonly unknown[]):Promise<T> {
  return withApplicationTransaction(pool,async client=>{
    const result=await client.query<{result:T}>(sql,[...values]);
    if(result.rows[0]?.result==null)throw new Error('Notification capability unavailable.');
    return result.rows[0].result;
  });
}
export function listPersonalNotifications(pool:DatabasePool,input:{sessionId:string;afterId?:string;snapshot?:string;limit?:number}) {
  return application<NotificationPage>(pool,'SELECT bm.notification_list($1,$2,$3,$4) AS result',[input.sessionId,input.afterId??null,input.snapshot??null,input.limit??50]);
}
/** The bell's count alone (migration 181): no page of notices and no inbox lock. Same rule as the list. */
export async function readUnreadNotificationCount(pool:DatabasePool,sessionId:string){
  return application<{unread_count:number;unread_capped:boolean}>(pool,'SELECT bm.notification_unread($1) AS result',[sessionId]);
}
export function personalNotification(pool:DatabasePool,input:{sessionId:string;id:string;read?:boolean}) {
  return application<NotificationDetail>(pool,'SELECT bm.notification_detail($1,$2,$3) AS result',[input.sessionId,input.id,input.read??null]);
}
export function notificationPreferences(pool:DatabasePool,sessionId:string,command?:{expected_version:number;push_opt_in:boolean;email_fallback:boolean},key?:string) {
  return application<NotificationPreferences>(pool,'SELECT bm.notification_preferences_command($1,$2,$3) AS result',[sessionId,command===undefined?null:JSON.stringify(command),key??null]);
}
export function notificationSubscription(pool:DatabasePool,sessionId:string,subscription:{endpoint:string;p256dh?:string;auth?:string},remove=false) {
  return application<{active:boolean}>(pool,'SELECT bm.notification_subscription($1,$2,$3) AS result',[sessionId,JSON.stringify(subscription),remove]);
}
export async function processOneNotificationEvent(pool:DatabasePool) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:{status:'idle'|'processed'|'retryable'|'quarantined'}}>('SELECT bm.notification_process_event() AS result')).rows[0]?.result));
}
export async function scheduleOneVoidSummary(pool:DatabasePool) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:{status:'idle'|'processed'}}>('SELECT bm.notification_schedule_void() AS result')).rows[0]?.result));
}
/** One bounded step: a POS report due reminder and/or a next-morning missing-report notice. */
export async function scheduleOnePosReportReminder(pool:DatabasePool) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:{status:'idle'|'processed'}}>('SELECT bm.notification_schedule_pos_reminders() AS result')).rows[0]?.result));
}
export interface NotificationDispatch {
  readonly status:'claimed';readonly id:string;readonly token:string;readonly channel:'push'|'email';readonly email:string|null;
  readonly subscription:{readonly endpoint:string;readonly keys:{readonly p256dh:string;readonly auth:string}}|null;
}
export async function claimNotificationDispatch(pool:DatabasePool) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:NotificationDispatch|{status:'idle'|'unknown'|'suppressed'}}>('SELECT bm.notification_dispatch_claim() AS result')).rows[0]?.result));
}
export type NotificationTransportOutcome='accepted'|'retryable'|'invalid_endpoint'|'unknown'|'unconfigured';
export async function settleNotificationDispatch(pool:DatabasePool,id:string,token:string,outcome:NotificationTransportOutcome) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:boolean}>('SELECT bm.notification_dispatch_settle($1,$2,$3) AS result',[id,token,outcome])).rows[0]?.result));
}
export async function notificationDispatchHealthy(pool:DatabasePool) {
  return withWorkerTransaction(pool,async c=>notificationValue((await c.query<{result:boolean}>('SELECT bm.notification_dispatch_healthy() AS result')).rows[0]?.result));
}

function notificationValue<T>(value:T|undefined):T {if(value===undefined)throw new Error("Notification capability unavailable.");return value;}

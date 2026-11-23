import { claimAccountantMail,claimNotificationDispatch,finalAccountantMail,settleAccountantMail,settleNotificationDispatch,type DatabasePool } from '@bm/database';
import type { NotificationTransport,NotificationOutcome } from '@bm/integrations';

export async function processOneNotificationDispatch(pool:DatabasePool,transport:NotificationTransport) {
  const claim=await claimNotificationDispatch(pool);
  if(claim.status!=='claimed')return claim;
  let outcome:NotificationOutcome;
  try{outcome=await transport.send(claim);}catch{outcome='unknown';}
  const settled=await settleNotificationDispatch(pool,claim.id,claim.token,outcome);
  return {status:settled?outcome:'unknown'};
}

/**
 * Closing months: the accountant gets an email when a closed month changes. Since 22 Nov 2026 (audit SEC-09) it carries
 * no records, amounts, names or reasons, only "sign in to see the changes"; the app shows the details after it checks
 * his access. Access, address and the count of changes he may see are read again right before the send.
 */
export async function processOneAccountantMail(pool:DatabasePool,transport:NotificationTransport,origin:string) {
  const claim=await claimAccountantMail(pool);
  if(claim===null)return {status:'idle' as const};
  const final=await finalAccountantMail(pool,{id:claim.id,token:claim.token});
  if(final===null)return {status:'not_authorized' as const};
  let outcome:NotificationOutcome;
  try{outcome=await transport.send({id:claim.id,channel:'email',email:final.email,subscription:null,message:accountantMailMessage(final,origin)});}catch{outcome='unknown';}
  await settleAccountantMail(pool,{id:claim.id,token:claim.token,outcome});
  return {status:outcome};
}

const escape=(value:string)=>value.replace(/[&<>"']/gu,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]??c);

/** The email: which month and station changed, how many records, and a sign-in button. Nothing else. */
export function accountantMailMessage(content:{readonly month:string;readonly location:string;readonly total:number},origin:string) {
  const records=content.total===1?'1 record':`${content.total} records`;
  const intro=`${records} changed in ${content.month} at ${content.location} after the month closed.`;
  const link=origin?`${origin}/accountant/changes`:'';
  const button='Sign in to see the changes';
  const footer=`If you downloaded ${content.month} already, download it again after you check the changes. You get this email because you are the accountant for ${content.location}.`;
  const subject=`${content.month} changed at ${content.location} (closed month)`;
  const text=['A closed month changed','',intro,'',...(link?[`${button}: ${link}`,'']:[`${button}.`,'']),footer].join('\n');
  const html=`<!doctype html><html lang="en"><body style="margin: 0; background: #f1f4f6">
<div style="max-width: 640px; box-sizing: border-box; background: #f1f4f6; font-family: 'Open Sans', system-ui, -apple-system, 'Segoe UI', Arial, sans-serif; color: #10243a; padding: 32px">
<div style="background: #fff; border-radius: 8px; padding: 28px">
<div style="font-weight: 700; font-size: 16px; color: #075a68; margin: 0 0 16px">Business Management</div>
<h1 style="margin: 0 0 16px; font-size: 22px">A closed month changed</h1>
<p style="margin: 0 0 16px; font-size: 15px; line-height: 1.5">${escape(records)} changed in <strong>${escape(content.month)}</strong> at <strong>${escape(content.location)}</strong> after the month closed.</p>
${link?`<p style="margin: 16px 0"><a href="${escape(link)}" style="display: inline-block; background: #075a68; color: #fff; text-decoration: none; font-weight: 600; border-radius: 8px; padding: 12px 20px">${button}</a></p>`:`<p style="margin: 16px 0">${button}.</p>`}
<p style="margin: 16px 0 0; font-size: 13px; color: #58677a; line-height: 1.5">${escape(footer)}</p>
</div></div></body></html>`;
  return {subject,text,html};
}

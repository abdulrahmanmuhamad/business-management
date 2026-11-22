import { claimAccountantMail,claimNotificationDispatch,recheckAccountantMail,settleAccountantMail,settleNotificationDispatch,type AccountantMailContent,type DatabasePool } from '@bm/database';
import type { NotificationTransport,NotificationOutcome } from '@bm/integrations';

export async function processOneNotificationDispatch(pool:DatabasePool,transport:NotificationTransport) {
  const claim=await claimNotificationDispatch(pool);
  if(claim.status!=='claimed')return claim;
  let outcome:NotificationOutcome;
  try{outcome=await transport.send(claim);}catch{outcome='unknown';}
  const settled=await settleNotificationDispatch(pool,claim.id,claim.token,outcome);
  return {status:settled?outcome:'unknown'};
}

/** Closing months (owner, 19 Nov 2026): the accountant gets an email listing the changes to a closed month (canvas "Email"). */
export async function processOneAccountantMail(pool:DatabasePool,transport:NotificationTransport,origin:string) {
  const claim=await claimAccountantMail(pool);
  if(claim===null)return {status:'idle' as const};
  // Authorization is read again right before the send; an accountant who lost access in the meantime gets nothing.
  if(!await recheckAccountantMail(pool,{id:claim.id,token:claim.token}))return {status:'not_authorized' as const};
  let outcome:NotificationOutcome;
  try{outcome=await transport.send({id:claim.id,channel:'email',email:claim.email,subscription:null,message:accountantMailMessage(claim.content,origin)});}catch{outcome='unknown';}
  await settleAccountantMail(pool,{id:claim.id,token:claim.token,outcome});
  return {status:outcome};
}

const escape=(value:string)=>value.replace(/[&<>"']/gu,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'})[c]??c);
const whoPhrase=(roles:readonly string[])=>{
  const names=[...new Set(roles)].map((role)=>role==='Manager'?'a manager':role==='Partner'?'a partner':'the owner');
  const text=names.length>1?`${names.slice(0,-1).join(', ')} and ${names.at(-1)}`:names[0]??'the owner';
  return text.charAt(0).toUpperCase()+text.slice(1);
};

/** The email text, laid out like the approved canvas: heading, one table per change, a button, and a short footer. */
export function accountantMailMessage(content:AccountantMailContent,origin:string) {
  const records=content.total===1?'a record':`${content.total} records`;
  const intro=`${whoPhrase(content.items.map((item)=>item.who))} changed ${records} in ${content.month} at ${content.location} after the month closed.`;
  const more=content.total-content.items.length;
  const link=origin?`${origin}/accountant`:'';
  const button=content.total===1?'See the change':'See the changes';
  const footer=`If you downloaded ${content.month} already, download it again to get the new numbers. You get this email because you are the accountant for ${content.location}.`;
  const subject=`${content.month} changed at ${content.location} (closed month)`;
  const text=[ 'A closed month changed','',intro,'',
    ...content.items.flatMap((item)=>[`Record: ${item.label} · ${item.day}`,`Before: ${item.before}`,`After: ${item.after}`,`Changed by: ${item.who} · ${item.when}`,'']),
    `Reason: ${content.reason}`,'',
    ...(more>0?[`And ${more} more ${more===1?'change':'changes'}.`,'']:[]),
    ...(link?[`${button}: ${link}`,'']:[]),footer].join('\n');
  const th='text-align: left; padding: 6px 0; color: #58677a; font-weight: 400; width: 40%; vertical-align: top';
  const td='padding: 6px 0';
  const row=(name:string,value:string,style=td)=>`<tr><th scope="row" style="${th}">${escape(name)}</th><td style="${style}">${escape(value)}</td></tr>`;
  const tables=content.items.map((item,index)=>`<table role="presentation" style="border-collapse: collapse; font-size: 15px; width: 100%${index>0?'; border-top: 1px solid #e0e4e7; margin-top: 4px':''}">${
    row('Record',`${item.label} · ${item.day}`)+row('Before',item.before)+row('After',item.after,`${td}; font-weight: 700`)+row('Changed by',`${item.who} · ${item.when}`)+
    (index===content.items.length-1?row('Reason',content.reason):'')}</table>`).join('');
  const html=`<!doctype html><html lang="en"><body style="margin: 0; background: #f1f4f6">
<div style="max-width: 640px; box-sizing: border-box; background: #f1f4f6; font-family: 'Open Sans', system-ui, -apple-system, 'Segoe UI', Arial, sans-serif; color: #10243a; padding: 32px">
<div style="background: #fff; border-radius: 8px; padding: 28px">
<div style="font-weight: 700; font-size: 16px; color: #075a68; margin: 0 0 16px">Business Management</div>
<h1 style="margin: 0 0 16px; font-size: 22px">A closed month changed</h1>
<p style="margin: 0 0 16px; font-size: 15px; line-height: 1.5">${escape(intro).replace(escape(content.month),`<strong>${escape(content.month)}</strong>`).replace(` at ${escape(content.location)} `,` at <strong>${escape(content.location)}</strong> `)}</p>
${tables}
${more>0?`<p style="margin: 12px 0 0; font-size: 15px">And ${more} more ${more===1?'change':'changes'}.</p>`:''}
${link?`<p style="margin: 16px 0"><a href="${escape(link)}" style="display: inline-block; background: #075a68; color: #fff; text-decoration: none; font-weight: 600; border-radius: 8px; padding: 12px 20px">${button}</a></p>`:''}
<p style="margin: 16px 0 0; font-size: 13px; color: #58677a; line-height: 1.5">${escape(footer)}</p>
</div></div></body></html>`;
  return {subject,text,html};
}

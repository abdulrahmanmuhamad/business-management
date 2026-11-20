import { claimAccountantMail,claimNotificationDispatch,settleAccountantMail,settleNotificationDispatch,type DatabasePool } from '@bm/database';
import type { NotificationTransport,NotificationOutcome } from '@bm/integrations';

export async function processOneNotificationDispatch(pool:DatabasePool,transport:NotificationTransport) {
  const claim=await claimNotificationDispatch(pool);
  if(claim.status!=='claimed')return claim;
  let outcome:NotificationOutcome;
  try{outcome=await transport.send(claim);}catch{outcome='unknown';}
  const settled=await settleNotificationDispatch(pool,claim.id,claim.token,outcome);
  return {status:settled?outcome:'unknown'};
}

/** Closing months (owner, 19 Nov 2026): one email per accountant per reopened month. Constant text, like every notice email. */
export async function processOneAccountantMail(pool:DatabasePool,transport:NotificationTransport) {
  const claim=await claimAccountantMail(pool);
  if(claim===null)return {status:'idle' as const};
  let outcome:NotificationOutcome;
  try{outcome=await transport.send({id:claim.id,channel:'email',email:claim.email,subscription:null});}catch{outcome='unknown';}
  await settleAccountantMail(pool,{id:claim.id,token:claim.token,outcome});
  return {status:outcome};
}

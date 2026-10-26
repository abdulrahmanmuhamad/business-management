import { claimNotificationDispatch,settleNotificationDispatch,type DatabasePool } from '@bm/database';
import type { NotificationTransport,NotificationOutcome } from '@bm/integrations';

export async function processOneNotificationDispatch(pool:DatabasePool,transport:NotificationTransport) {
  const claim=await claimNotificationDispatch(pool);
  if(claim.status!=='claimed')return claim;
  let outcome:NotificationOutcome;
  try{outcome=await transport.send(claim);}catch{outcome='unknown';}
  const settled=await settleNotificationDispatch(pool,claim.id,claim.token,outcome);
  return {status:settled?outcome:'unknown'};
}

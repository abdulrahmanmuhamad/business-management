import { claimPncFoundationJob, settlePncFoundationJob, type DatabasePool, type PncFoundationOutcome } from '@bm/database';
// No genuine source adapter is registered. The synthetic adapter emits no extracted facts.
// Dispatch receives only an opaque claim. Document contents can never select authority.
export interface PncExtractionAdapter { readonly kind:'synthetic'; dispatch(signal:AbortSignal):Promise<PncFoundationOutcome>; }
export const syntheticPncAdapter:PncExtractionAdapter=Object.freeze({kind:'synthetic',dispatch:async()=> 'synthetic_attention' as const});
export async function processOnePncIngestionWork(pool:DatabasePool, adapter?:PncExtractionAdapter) {
 const claim=await claimPncFoundationJob(pool,30);
 if(claim.status!=='claimed')return {status:claim.status};
 let outcome:PncFoundationOutcome='adapter_unavailable';
 if(adapter){
 const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
 try{outcome=await Promise.race([adapter.dispatch(controller.signal),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('PNC extraction deadline exceeded.'));},5000);})]);}
 catch{outcome='transient_failure';}finally{clearTimeout(timer);controller.abort();}
 }
 // Runtime output is untrusted too: do not let an adapter pick a capability or settlement mode.
 if(!['synthetic_attention','adapter_unavailable','transient_failure'].includes(outcome))outcome='adapter_unavailable';
 return settlePncFoundationJob(pool,claim,outcome);
}

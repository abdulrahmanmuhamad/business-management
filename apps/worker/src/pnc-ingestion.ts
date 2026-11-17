import { createHash } from 'node:crypto';
import { claimPncFoundationJob, settlePncFoundationJob, readPncImageSource, settlePncImage, type DatabasePool, type PncFoundationOutcome } from '@bm/database';
import { validatePrivateEvidenceObjectKey, type PrivateObjectStorage } from '@bm/integrations';
import type { PncImageAdapter } from './pnc-local-ocr.js';
// Synthetic dispatch emits no facts. Image adapters receive leased, verified bytes.
// Dispatch receives only an opaque claim. Document contents can never select authority.
export interface PncExtractionAdapter { readonly kind:'synthetic'; dispatch(signal:AbortSignal):Promise<PncFoundationOutcome>; }
export const syntheticPncAdapter:PncExtractionAdapter=Object.freeze({kind:'synthetic',dispatch:async()=> 'synthetic_attention' as const});
export async function processOnePncIngestionWork(pool:DatabasePool, adapter?:PncExtractionAdapter|PncImageAdapter, storage?:PrivateObjectStorage) {
 const claim=await claimPncFoundationJob(pool,30);
 if(claim.status!=='claimed')return {status:claim.status};
 let outcome:PncFoundationOutcome='adapter_unavailable';
 if(adapter?.kind==='local_image'&&storage){
  const controller=new AbortController();// The hosted reader gets 14 s, then the local reader the rest; the job lease is 30 s.
  const timer=setTimeout(()=>controller.abort(),27000);
  try {
   const source=await readPncImageSource(pool,claim);
   if(!source)return settlePncFoundationJob(pool,claim,'adapter_unavailable');
   const identity={tenantId:source.tenant_id,evidenceId:source.evidence_id,objectVersion:source.evidence_version};
   const object=await storage.open({...identity,key:validatePrivateEvidenceObjectKey(source.storage_key,identity)});
   const chunks:Buffer[]=[];let size=0;
   for await(const chunk of object.body){size+=chunk.byteLength;if(size>20*1024*1024)throw Error('PNC image size exceeded.');chunks.push(Buffer.from(chunk));controller.signal.throwIfAborted();}
   const bytes=Buffer.concat(chunks);
   if(BigInt(size)!==BigInt(source.byte_size)||createHash('sha256').update(bytes).digest('hex')!==source.checksum_sha256)throw Error('PNC image integrity mismatch.');
   const extraction=await adapter.extract(bytes,source.media_type,controller.signal);
   return await settlePncImage(pool,claim,extraction);
  }catch{return await settlePncFoundationJob(pool,claim,'transient_failure');}
  finally{clearTimeout(timer);controller.abort();}
 }
 if(adapter?.kind==='synthetic'){
 const controller=new AbortController();let timer:ReturnType<typeof setTimeout>|undefined;
 try{outcome=await Promise.race([adapter.dispatch(controller.signal),new Promise<never>((_,reject)=>{timer=setTimeout(()=>{controller.abort();reject(new Error('PNC extraction deadline exceeded.'));},5000);})]);}
 catch{outcome='transient_failure';}finally{clearTimeout(timer);controller.abort();}
 }
 // Runtime output is untrusted too: do not let an adapter pick a capability or settlement mode.
 if(!['synthetic_attention','adapter_unavailable','transient_failure'].includes(outcome))outcome='adapter_unavailable';
 return settlePncFoundationJob(pool,claim,outcome);
}

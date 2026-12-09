import { stat } from "node:fs/promises";
import { databaseErrorCode, inspectCustomerExportArtifact, readCustomerExport,
  type CustomerExportRecord, type CustomerExportReceipt, type DatabasePool } from "@bm/database";
import { customerExportArtifactPath, digestCustomerExportArtifact } from "@bm/integrations";

function publicFields(record: CustomerExportRecord): CustomerExportReceipt {
  return { id:record.id,request_key:record.request_key,state:record.state,format_version:record.format_version,attempts:record.attempts,
    created_at:record.created_at,updated_at:record.updated_at,completed_at:record.completed_at,error_code:record.error_code,
    byte_size:record.byte_size,sha256:record.sha256,download_path:record.download_path };
}
/** Lists do a bounded presence check and advertise prepared, not ready. The
 * owner's explicit detail check verifies one complete artifact before ready.
 * Original receipt/manifest identity is never rewritten by a missing file.
 */
export async function customerExportAvailability(pool: DatabasePool, sessionId: string, tenantId: string,
  record: CustomerExportRecord, verifyIntegrity: boolean,signal?:AbortSignal): Promise<CustomerExportReceipt> {
  signal?.throwIfAborted();
  const visible=publicFields(record);
  if(record.state!=="ready")return visible;
  const identity=await inspectCustomerExportArtifact(pool,sessionId,tenantId,record.id);
  try {
    const root=process.env.PRIVATE_OBJECT_STORAGE_ROOT;
    if(root===undefined)throw new Error("Private export storage is unconfigured.");
    const path=customerExportArtifactPath(root,{tenantId:identity.tenant_id,exportId:identity.id,token:identity.artifact_token});
    const file=await stat(path,{bigint:true});
    if(!file.isFile()||file.size.toString()!==record.byte_size)throw new Error("Export artifact is unavailable.");
    if(!verifyIntegrity)return {...visible,state:"prepared",download_path:null};
    let checkedAt=0;
    const check=async()=>{
      const current=await readCustomerExport(pool,sessionId,tenantId,record.id);
      if(current.state!=="ready"||current.sha256!==record.sha256)throw new Error("Export changed during verification.");
    };
    const integrity=await digestCustomerExportArtifact(path,async()=>{
      if(Date.now()-checkedAt<1000)return;
      await check();checkedAt=Date.now();
    },signal,BigInt(record.byte_size??"0"));
    await check();
    if(integrity.sha256!==record.sha256||integrity.byteSize.toString()!==record.byte_size)throw new Error("Export integrity verification failed.");
    return visible;
  } catch(error) {
    if(signal?.aborted)throw error;
    if(databaseErrorCode(error)==="BM404")throw error;
    return {...visible,state:"unavailable",error_code:"ARTIFACT_UNAVAILABLE",download_path:null};
  }
}

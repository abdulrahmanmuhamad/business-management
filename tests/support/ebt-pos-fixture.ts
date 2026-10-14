import { randomUUID } from "node:crypto";
import type { submitPosReport as SubmitPosReport, recordEvidencedSales as RecordEvidencedSales, DatabasePool } from "../../packages/database/src/index";

/** Local synthetic evidence metadata; no claim of real POS integration or files. */
export async function seedEbtPos({ submitPosReport, recordEvidencedSales }: { submitPosReport: typeof SubmitPosReport; recordEvidencedSales: typeof RecordEvidencedSales }, pool:DatabasePool, inspector:DatabasePool, input:{tenant:string;location:string;ownerId:string;sessionId:string;date:string}) {
  const id=randomUUID(),client=await inspector.connect();
  try {
    await client.query("BEGIN");
    await client.query(`INSERT INTO bm.evidence_objects(tenant_id,id,location_id,purpose,source_kind,sensitivity,status,current_object_version,created_by_actor_id)
      VALUES($1,$2,$3,'pos_report','manual_upload','operational','clean',1,$4)`,[input.tenant,id,input.location,input.ownerId]);
    await client.query(`INSERT INTO bm.evidence_object_versions(tenant_id,evidence_id,object_version,original_filename,media_type,byte_size,checksum_sha256,storage_provider,storage_key,created_by_actor_id)
      VALUES($1,$2,1,'synthetic-pos.pdf','application/pdf',8,$3,'local-test',$4,$5)`,[input.tenant,id,"a".repeat(64),`tenants/${input.tenant}/evidence/${id}/versions/1/original`,input.ownerId]);
    await client.query("COMMIT");
  }catch(e){await client.query("ROLLBACK");throw e;}finally{client.release();}
  const report=await submitPosReport(pool,{sessionId:input.sessionId,locationId:input.location,business_date:input.date,shift_assignment_id:null,
    evidence_id:id,evidence_version:1,override_note:"Synthetic local owner override",idempotencyKey:randomUUID()});
  return recordEvidencedSales(pool,{sessionId:input.sessionId,locationId:input.location,business_date:input.date,report_id:report.id,report_version:report.version,
    gross_sales:{currency:"USD",minor_units:"123456"},void_total:null,categories:[],evidence_id:id,idempotencyKey:randomUUID()});
}

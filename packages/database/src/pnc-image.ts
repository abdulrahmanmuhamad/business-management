import { withApplicationTransaction, withWorkerTransaction, type DatabasePool } from './pool.js';
import type { PncJobClaim, PncJobResult } from './pnc-worker.js';
import type { PncSession, PncFields } from './pnc.js';

export interface PncImageExtraction {
  readonly fields: PncFields;
  readonly field_evidence: readonly {field:string;page:number;text:string}[];
  readonly safe_serial: string|null;
  readonly raw_text: string;
  readonly reasons: readonly string[];
  /** Each cashier section's Total, only when every one is readable and they add up to the Day Totals total. */
  readonly cashiers?: readonly {readonly name:string;readonly minor_units:string}[];
  readonly provenance?:{readonly engine:string;readonly engine_version:string;readonly model_sha256:string;readonly pipeline_version:string};
}
export interface PncImageSource {
  readonly tenant_id:string; readonly evidence_id:string; readonly evidence_version:number;
  readonly storage_key:string; readonly media_type:string; readonly checksum_sha256:string;
  readonly byte_size:string;
}
export async function readPncImageSource(pool:DatabasePool,claim:PncJobClaim):Promise<PncImageSource|null> {
  return withWorkerTransaction(pool,async client=>(await client.query<{result:PncImageSource|null}>(
    'SELECT bm.pnc_image_source($1,$2,$3,$4) AS result',[claim.job_id,claim.attempt_number,claim.lease_token,claim.job_version])).rows[0]?.result??null);
}
export async function settlePncImage(pool:DatabasePool,claim:PncJobClaim,extraction:PncImageExtraction):Promise<PncJobResult> {
  return withWorkerTransaction(pool,async client=>{
    const response=await client.query<{result:PncJobResult}>('SELECT bm.pnc_settle_image($1,$2,$3,$4,$5::jsonb) AS result',
      [claim.job_id,claim.attempt_number,claim.lease_token,claim.job_version,JSON.stringify(extraction)]);
    if(!response.rows[0])throw Error('PNC image settlement unavailable.');return response.rows[0].result;
  });
}
export async function pncSiteSettings(pool:DatabasePool,input:PncSession & {readonly command?:{
  readonly expected_version:number;readonly site_name:string;readonly safe_serial:string|null;
  readonly mapping_evidence_id:string;readonly mapping_evidence_version:number;readonly approval_note:string;readonly idempotency_key:string;
}}):Promise<Record<string,unknown>> {
  return withApplicationTransaction(pool,async client=>{
    const response=await client.query<{result:Record<string,unknown>}>('SELECT bm.pnc_site_settings($1,$2,$3,$4::jsonb) AS result',
      [input.sessionId,input.supportGrantId??null,input.locationId,input.command?JSON.stringify(input.command):null]);
    if(!response.rows[0])throw Error('PNC settings unavailable.');return response.rows[0].result;
  });
}

import { withApplicationTransaction, type DatabasePool } from "./pool.js";

export interface PncSession {
  readonly sessionId: string;
  readonly supportGrantId?: string;
  readonly locationId: string;
}
export interface PncFields {
  readonly report_identifier: string | null;
  readonly machine_identifier: string | null;
  readonly starts_at: string | null;
  readonly ends_at: string | null;
  readonly total: { readonly currency: string; readonly minor_units: string } | null;
  readonly coverage_evidence: {
    readonly claim: "ONE_MACHINE" | "ALL_APPLICABLE" | "PARTIAL" | "AMBIGUOUS" | "UNRESOLVED";
    readonly source_machine_identifiers: readonly string[];
    readonly source_statement: string | null;
  };
}
export interface PncCandidate extends Record<string, unknown> {
  readonly id: string;
  readonly version: number;
  readonly evidence_id: string;
  readonly evidence_version: number;
  readonly status: "queued" | "needs_attention" | "validated" | "posted";
  readonly fields: PncFields;
  readonly validation_reasons: readonly string[];
  readonly submitted_by_name?: string | null;
  readonly submitted_at?: string;
  readonly replaces_report_id?: string | null;
  readonly posted_automatically?: boolean;
}
export interface PncReport extends Record<string, unknown> {
  readonly id: string;
  readonly version: number;
  readonly candidate_id: string;
  readonly window_id: string;
  readonly supersedes_id: string | null;
  readonly machine_total: { readonly currency: string; readonly minor_units: string };
  readonly posted_automatically?: boolean;
}
export interface PncPage extends Record<string, unknown> {
  readonly items: readonly Record<string, unknown>[];
  readonly next_id: string | null;
  readonly next_version: number | null;
  readonly as_of: string;
  readonly authority: string;
}
async function capability<T>(pool: DatabasePool, statement: string, values: readonly unknown[]): Promise<T> {
  return withApplicationTransaction(pool, async client => {
    const result = await client.query<{ result: T }>(statement, [...values]);
    if (result.rows[0] === undefined) throw new Error("PNC capability returned no result.");
    return result.rows[0].result;
  });
}
function context(input: PncSession): readonly unknown[] {
  return [input.sessionId, input.supportGrantId ?? null, input.locationId];
}
export function configurePncSource(pool: DatabasePool, input: PncSession & {
  readonly expectedVersion: number;
  readonly machineId: string;
  readonly printedIdentifier: string;
  readonly allowMissingIdentifier: boolean;
  readonly mappingEvidenceId: string;
  readonly mappingEvidenceVersion: number;
  readonly approvalNote: string;
  readonly idempotencyKey: string;
}): Promise<{ location_id: string; version: number; machine_id: string }> {
  return capability(pool, "SELECT bm.pnc_configure($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) AS result",
    [...context(input), input.expectedVersion, input.machineId, input.printedIdentifier, input.allowMissingIdentifier,
      input.mappingEvidenceId, input.mappingEvidenceVersion, input.approvalNote, input.idempotencyKey]);
}
export function capturePncCandidate(pool: DatabasePool, input: PncSession & {
  readonly evidenceId: string;
  readonly evidenceVersion: number;
  readonly shiftAssignmentId: string | null;
  readonly replacesReportId?: string;
  readonly expectedReplacedVersion?: number;
  readonly overrideNote?: string;
  readonly idempotencyKey: string;
}): Promise<PncCandidate> {
  return capability(pool, "SELECT bm.pnc_capture($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result",
    [...context(input), input.evidenceId, input.evidenceVersion, input.shiftAssignmentId, input.replacesReportId ?? null,
      input.expectedReplacedVersion ?? null, input.overrideNote ?? null, input.idempotencyKey]);
}
export function resolvePncCandidate(pool: DatabasePool, input: PncSession & {
  readonly candidateId: string;
  readonly expectedVersion: number;
  readonly fields: PncFields;
  readonly fieldEvidence: readonly Record<string, unknown>[];
  readonly idempotencyKey: string;
}): Promise<PncCandidate> {
  return capability(pool, "SELECT bm.pnc_resolve_candidate($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8) AS result",
    [...context(input), input.candidateId, input.expectedVersion, JSON.stringify(input.fields), JSON.stringify(input.fieldEvidence), input.idempotencyKey]);
}
export function postPncReport(pool: DatabasePool, input: PncSession & {
  readonly candidateId: string;
  readonly expectedVersion: number;
  readonly idempotencyKey: string;
}): Promise<PncReport> {
  return capability(pool, "SELECT bm.pnc_post_report($1,$2,$3,$4,$5,$6) AS result",
    [...context(input), input.candidateId, input.expectedVersion, input.idempotencyKey]);
}
export function discoverPnc(pool: DatabasePool, input: PncSession & {
  readonly collection: "candidates" | "reports" | "candidate" | "report" | "candidate_history" | "report_history" | "source_history";
  readonly recordId?: string;
  readonly limit?: number;
  readonly afterId?: string;
  readonly afterVersion?: number;
  readonly asOf?: string;
  readonly authority?: string;
}): Promise<PncPage | PncCandidate | PncReport> {
  return capability(pool, "SELECT bm.pnc_discover($1,$2,$3,$4,$5,$6,$7,$8,$9::timestamptz,$10) AS result",
    [...context(input), input.collection, input.recordId ?? null, input.limit ?? 50, input.afterId ?? null,
      input.afterVersion ?? null, input.asOf ?? null, input.authority ?? null]);
}

// Resolution and posting share one transaction: a failed head/version check retains no partial review.
export function resolveAndPostPncCandidate(pool: DatabasePool, input: PncSession & {
 readonly candidateId:string; readonly expectedVersion:number; readonly fields:PncFields;
 readonly fieldEvidence:readonly Record<string,unknown>[]; readonly idempotencyKey:string;
}):Promise<PncCandidate> {
 return withApplicationTransaction(pool,async client=>{
 const response=await client.query<{result:PncCandidate}>('SELECT bm.pnc_resolve_candidate($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,$8) AS result',
 [...context(input),input.candidateId,input.expectedVersion,JSON.stringify(input.fields),JSON.stringify(input.fieldEvidence),input.idempotencyKey]);
 const candidate=response.rows[0]?.result;if(!candidate)throw new Error('PNC resolution unavailable.');
 if(candidate.status==='validated')await client.query('SELECT bm.pnc_post_report($1,$2,$3,$4,$5,$6)',[...context(input),candidate.id,candidate.version,input.idempotencyKey]);
 const final=await client.query<{result:PncCandidate}>("SELECT bm.pnc_discover($1,$2,$3,'candidate',$4,50,NULL,NULL,NULL,NULL) AS result",[...context(input),input.candidateId]);
 if(!final.rows[0])throw new Error('PNC candidate unavailable.');return final.rows[0].result;
 });
}

export function capturePncOperation(pool:DatabasePool,input:Parameters<typeof capturePncCandidate>[1]):Promise<{operation_id:string}> {
 return withApplicationTransaction(pool,async client=>{
 const result=await client.query<{result:PncCandidate}>('SELECT bm.pnc_capture($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) AS result',[...context(input),input.evidenceId,input.evidenceVersion,input.shiftAssignmentId,input.replacesReportId??null,input.expectedReplacedVersion??null,input.overrideNote??null,input.idempotencyKey]);
 const candidate=result.rows[0]?.result;if(!candidate)throw new Error('PNC capture unavailable.');
 const status=await client.query<{result:{operation_id:string}}>('SELECT bm.pnc_candidate_operation($1,$2,$3,$4) AS result',[...context(input),candidate.id]);
 if(!status.rows[0])throw new Error('PNC status unavailable.');return status.rows[0].result;
 });
}

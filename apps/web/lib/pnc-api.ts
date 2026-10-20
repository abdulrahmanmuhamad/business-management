import { strictObjectBody, uuidString } from './api-security';
import { parsePosReportCreate } from './pos-api';
import type { PncFields, PncReconcileCommand } from '@bm/database';
export function parsePncSubmission(value: unknown) {
 const body = strictObjectBody(value, ['evidence_id','evidence_version','shift_assignment_id','replaces_report_id','expected_replaced_version','override_note']);
 if (!body) return null;
 const parsed = parsePosReportCreate({...body,business_date:'2026-01-01'});
 if (!parsed || (parsed.shift_assignment_id === null ? !parsed.override_note?.trim() : parsed.override_note !== undefined)) return null;
 return {evidenceId:parsed.evidence_id,evidenceVersion:parsed.evidence_version,shiftAssignmentId:parsed.shift_assignment_id,
 ...(parsed.replaces_report_id ? {replacesReportId:parsed.replaces_report_id,expectedReplacedVersion:parsed.expected_replaced_version} : {}),
 ...(parsed.override_note === undefined ? {} : {overrideNote:parsed.override_note})};
}
export function parsePncResolution(value: unknown) {
 const body = strictObjectBody(value,['expected_version','fields','field_evidence']);
 if (!body || !Number.isSafeInteger(body.expected_version) || Number(body.expected_version)<1) return null;
 const fields = strictObjectBody(body.fields,['report_identifier','machine_identifier','starts_at','ends_at','total','coverage_evidence']);
 if (!fields || Object.keys(fields).length!==6) return null;
 for (const key of ['report_identifier','machine_identifier','starts_at','ends_at']) {
 const v=fields[key]; if(v!==null && (typeof v!=='string' || v.length<1 || v.length>200))return null;
 }
 const refs=body.field_evidence;
 if (!Array.isArray(refs) || refs.length>100) return null;
 for(const ref of refs){const r=strictObjectBody(ref,['field','page','text','bounding_box']);
 if(!r || typeof r.field!=='string' || r.field.length<1 || r.field.length>100 || !Number.isSafeInteger(r.page) || Number(r.page)<1 || Number(r.page)>999999 ||
 (r.text!==undefined && (typeof r.text!=='string'||r.text.length>1000)) ||
 (r.bounding_box!==undefined && (!Array.isArray(r.bounding_box)||r.bounding_box.length!==4||r.bounding_box.some((n:unknown)=>typeof n!=='number'||!Number.isFinite(n)||n<0||n>1))))return null;
 }
 return {expectedVersion:Number(body.expected_version),fields:fields as unknown as PncFields,fieldEvidence:refs as Record<string,unknown>[]};
}
export function pncLocation(value: string | null) {return uuidString(value);}

export function parseReconcileRequest(raw:unknown):PncReconcileCommand|null {
 const b=strictObjectBody(raw,['scope','machine_id','reports','expected_window_config_version_id']);
 if(!b||Object.keys(b).length!==4||!['ONE_MACHINE','ALL_APPLICABLE'].includes(String(b.scope))||
  (b.scope==='ONE_MACHINE'?typeof b.machine_id!=='string'||!uuidString(b.machine_id):b.machine_id!==null)||
  typeof b.expected_window_config_version_id!=='string'||!uuidString(b.expected_window_config_version_id)||
  !Array.isArray(b.reports)||b.reports.length!==1)return null;
 const report=strictObjectBody(b.reports[0],['report_id','expected_report_version']);
 if(!report||Object.keys(report).length!==2||typeof report.report_id!=='string'||!uuidString(report.report_id)||
  !Number.isSafeInteger(report.expected_report_version)||Number(report.expected_report_version)<1)return null;
 return b as unknown as PncReconcileCommand;
}

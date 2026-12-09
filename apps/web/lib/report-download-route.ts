import { withCustomerExportBudget } from "./customer-export-budget";
import {authorize} from '@bm/domain';
import {getCashSettings,readOperationalReport} from '@bm/database';
import {authenticatedContext,policyPool} from './server-context';
import {posSession} from './pos-api';
import {uuidString} from './api-security';
import {reportContext,reportError,reportFailure} from './report-routes';
import {collectReportDays,presentReport,reportIdentity,reportColumns,lineCells,type CashLabels,type ReportRevision,type ReportDay,type ReportDocument} from './report-presentation';
import {renderReportCsv,renderReportExcel,renderReportPdf,UnsupportedReportPdfText} from './report-renderers';
import {checkCancelled,exportRefusedResponse,withExportBudget} from './export-budget';
type Context=Exclude<Awaited<ReturnType<typeof reportContext>>,Response>;
export function canExportReport(c:Context,report:ReportRevision){return c.policy.membership?.role!=='employee'&&report.location_ids.every(locationId=>authorize(c.policy,{locationId,feature:'financial_reports',action:'export',fields:['reports.*']}).allowed);}
const escape=(text:string)=>text.replace(/[&<>"']/gu,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]??c));
export function renderReportPrint(document:ReportDocument){return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Operational report - Revision ${document.revision.version}</title><style>@page{size:A4 landscape;margin:12mm}body{font:12px system-ui;color:#17343d;margin:20px}p{overflow-wrap:anywhere}table{border-collapse:collapse;width:100%;table-layout:fixed}th,td{border-bottom:1px solid #ccd8dd;text-align:left;padding:6px;vertical-align:top;overflow-wrap:anywhere;white-space:pre-wrap}th{background:#edf4f4}thead{display:table-header-group}tr{break-inside:avoid}h1{font-size:22px}@media print{.print-help{display:none}body{margin:0;font-size:9px}}</style><body><p class="print-help">Use your browser's Print command to print this selected revision.</p><h1>${escape(reportIdentity(document.revision)[0]??'Operational report')}</h1>${reportIdentity(document.revision).slice(1).map(s=>`<p>${escape(s)}</p>`).join('')}<table><thead><tr>${reportColumns.map(s=>`<th scope="col">${escape(s)}</th>`).join('')}</tr></thead><tbody>${document.lines.map(line=>`<tr>${lineCells(line).map(s=>`<td>${escape(s)}</td>`).join('')}</tr>`).join('')}</tbody></table></body></html>`;}
export async function reportDownloadGET(request:Request,context:{params:Promise<{reportId:string}>}){
 const c=await reportContext(request);if(c instanceof Response)return c;
 const {reportId}=await context.params,q=new URL(request.url).searchParams,format=q.get('format');
 if(!uuidString(reportId))return reportError('NOT_FOUND',404);
 if(q.size!==1||q.getAll('format').length!==1||!format||!['pdf','xlsx','csv','print'].includes(format))return reportError('INVALID_REQUEST',400);
 const session=posSession(c),read=()=>readOperationalReport<ReportRevision>(policyPool(),{...session,kind:'report',id:reportId});
 let revision:ReportRevision;
 try{revision=await read();if(!canExportReport(c,revision))return reportError('NOT_FOUND',404);}catch(e){return reportFailure(e);}
 const revalidate=async()=>{
  const fresh=await authenticatedContext(request.headers);
  if(fresh===null||fresh.session.session.id!==c.session.session.id||fresh.policy.tenantId!==c.policy.tenantId||fresh.policy.supportGrantId!==c.policy.supportGrantId||!canExportReport(fresh,revision))return false;
  await read();return true;
 };
  if(c.policy.tenantId===undefined)return reportError("NOT_FOUND",404);
  return withCustomerExportBudget(policyPool(), { sessionId: c.session.session.id,actorId: c.session.user.id,expectedTenantId: c.policy.tenantId,revalidate }, request.signal, async (budgetSignal, localPersonKey) => {
 // Post-#227 audit F07: operational report files are prepared inside the shared export budget, by user.
 try{return await withExportBudget(localPersonKey,budgetSignal,async()=>{
  const days=await collectReportDays(revision,after=>readOperationalReport<{report_id:string;items:ReportDay[];next_ordinal:string|null}>(policyPool(),{...session,kind:'rows',id:reportId,afterOrdinal:after,limit:100}),budgetSignal);
  // Each location's own Safe Drop category names; a location whose names cannot be read uses the defaults.
  const labels=new Map<string,CashLabels>();
  await Promise.all(revision.location_ids.map(async locationId=>{try{labels.set(locationId,(await getCashSettings(policyPool(),{sessionId:session.sessionId,locationId})).labels);}catch{/* defaults */}}));
  checkCancelled(budgetSignal);
  const document=presentReport(revision,days,labels);
  checkCancelled(budgetSignal);
  let body:Buffer|null=null;
  try{body=format==='pdf'?await renderReportPdf(document):format==='xlsx'?await renderReportExcel(document):format==='csv'?renderReportCsv(document):Buffer.from(renderReportPrint(document));}
  catch(e){if(!(e instanceof UnsupportedReportPdfText))throw e;}
  // Re-resolve policy after potentially expensive rendering; re-read the same
  // immutable revision for source-field/legacy/current session checks. The
  // selected snapshot is never replaced by a new series head.
  const fresh=await reportContext(request);if(fresh instanceof Response)return fresh;
  if(fresh.session.session.id!==c.session.session.id||fresh.policy.tenantId!==c.policy.tenantId||fresh.policy.supportGrantId!==c.policy.supportGrantId||!canExportReport(fresh,revision))return reportError('NOT_FOUND',404);
  await read();checkCancelled(budgetSignal);
  if(body===null)return reportError('PDF_TEXT_UNSUPPORTED',422);
  const types:Record<string,string>={pdf:'application/pdf',xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',csv:'text/csv; charset=utf-8',print:'text/html; charset=utf-8'};
  const filename=`operational-report-${reportId}-r${revision.version}.${format==='print'?'html':format}`;
  return new Response(new Uint8Array(body),{headers:{'content-type':types[format]??'application/octet-stream','content-disposition':`${format==='print'?'inline':'attachment'}; filename="${filename}"`,'cache-control':'no-store, private',pragma:'no-cache','x-content-type-options':'nosniff','referrer-policy':'no-referrer','content-security-policy':"default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
 });}catch(e){return exportRefusedResponse(e)??reportFailure(e);}
  });
}

import {checkCancelled,ExportRefused} from './export-budget';
// Screen and every renderer consume this projection. No source totals or
// variances are calculated here; canonical exact strings are never Numbers.
export interface ReportRevision {
 readonly id:string;readonly version:number;readonly supersedes_id:string|null;
 readonly period:string;readonly from_date:string;readonly through_date:string;
 readonly location_ids:readonly string[];readonly snapshot_at:string;readonly generated_at:string;
 readonly freshness:'current'|'revision_pending'|'superseded';readonly summary:readonly Record<string,unknown>[];
}
export interface ReportDay extends Record<string,unknown> {
 readonly location_id:string;readonly location_name:string;readonly business_date:string;
 readonly calendar:{readonly timezone:string;readonly cutoff:string;readonly currency:string;readonly currency_precision:number;readonly starts_at:string;readonly ends_at:string};
}
export interface ReportLine {readonly location:string;readonly period:string;readonly timezone:string;readonly section:string;readonly measure:string;readonly value:string;readonly unit:string}
export interface ReportDocument {readonly revision:ReportRevision;readonly lines:readonly ReportLine[]}
export const reportQualification='Operational report. Source coverage may be incomplete. Safe Drops are cash movements; EBT is a tender breakdown. Neither adds to POS sales. Lottery difference is Actual minus Registered; PNC difference is machine total minus recorded drops. Fuel over/short is measured minus expected closing.';
export const reportColumns=['Location','Period / business date','Timezone / business cutoff','Section','Measure / coverage','Exact value','Unit'] as const;
export function lineCells(line:ReportLine):string[]{return [line.location,line.period,line.timezone,line.section,line.measure,line.value,line.unit];}
export function reportIdentity(r:ReportRevision):string[]{return [`Operational ${r.period} report`,`${r.from_date} through ${r.through_date}`,`Revision ${r.version} · ${r.freshness.replaceAll('_',' ')}`,`As of ${r.snapshot_at} · Generated ${r.generated_at}`,reportQualification,'Missing means no authorized value; zero is a recorded numeric zero. Amounts are exact minor units; quantities are exact US gallons. Coverage counts qualify partial sums.'] ;}
const names:Record<string,string>={safe_drops:'Safe Drops',pnc:'PNC',regular:'Reg Safe',liquid:'Liquid Cash',payouts:'Payouts',pos:'POS',fuel:'Fuel',ebt:'EBT tender',lottery:'Lottery',modules:'Module coverage',pnc_windows:'PNC windows',scope:'Included scope',non_payroll_only:'Non-payroll only',all_authorized:'All authorized payouts',lottery_sales:'Lottery Sales',lottery_payouts:'Lottery Payouts',scratch_off_sales:'Scratch-Off Sales',difference:'Difference (Actual minus Registered)',over_short:'Over/short (measured minus expected)',gross:'Gross sales',void:'Void',pos_gross:'POS gross',safe_drop_movements:'Safe Drop movements',ebt_tender:'EBT tender',cutoff:'Business cutoff',timezone:'Timezone',currency_precision:'Currency decimal places',starts_at:'Interval starts (included)',ends_at:'Interval ends (excluded)',persisted:'Retained calendar used',comparison_state:'Comparison state',expected_closing:'Expected closing',receipt_state:'Receipt state',review_state:'Review state',input_count:'Included source references'};
export function reportLabel(key:string):string{return names[key]??key.replaceAll('_',' ').replace(/^./u,c=>c.toUpperCase());}
// Closed representation is already server-authorized. Technical identity and
// policy metadata are deliberately not part of the human-readable projection.
function visible(key:string){return ['grade_id','tank_id','machine_id'].includes(key)||!/(?:^id$|_id$|^configuration_version$|^representation_version$|^metadata_policy_version$)/u.test(key);}
/** The names a location gives its Safe Drop categories (set by its owner or manager). Display only. */
export interface CashLabels {readonly pnc_safe:string;readonly reg_safe:string;readonly liquid_cash:string;readonly vendor?:string;readonly payroll?:string;readonly owner_expense?:string}
interface PresentationOutput {lines:ReportLine[];characters:number;labels?:CashLabels|undefined}
function measureLabel(key:string,output:PresentationOutput):string{
 // A payout category the store renamed; its standard name here stays as it was.
 const renamed=key==='vendor'?[output.labels?.vendor,'Vendor']:key==='payroll'?[output.labels?.payroll,'Employee payment']:key==='owner_expense'?[output.labels?.owner_expense,'Owner expense']:[];
 if(renamed[0]!==undefined&&renamed[0]!==renamed[1])return renamed[0];
 return key==='regular'&&output.labels?output.labels.reg_safe:key==='liquid'&&output.labels?output.labels.liquid_cash:reportLabel(key);
}
function append(output:PresentationOutput,line:ReportLine){
 output.characters+=lineCells(line).reduce((n,value)=>n+value.length,0);
 // Post-#240 audit CP18: the size limit is a refusal (413), not a server error.
 if(output.lines.length>=100000||output.characters>10000000)throw new ExportRefused('too_large');
 output.lines.push(line);
}
function walk(value:unknown,path:string[],base:Omit<ReportLine,'measure'|'value'|'unit'>,output:PresentationOutput):void {
 if(value!==null&&typeof value==='object'&&!Array.isArray(value)){
  const object=value as Record<string,unknown>;
  if(typeof object.minor_units==='string'&&typeof object.currency==='string'){
   append(output,{...base,measure:path.join(' / '),value:object.minor_units,unit:`${object.currency} minor units`});return;
  }
  // Categories the store added (migration 293) are keyed by their own names.
  if(path.at(-1)==='Categories'){for(const [name,item] of Object.entries(object))walk(item,[...path,name],base,output);return;}
  for(const [key,item] of Object.entries(object))if(visible(key)&&!(key==='payroll'&&object.scope==='non_payroll_only'))walk(item,[...path,key==='total'&&object.scope==='non_payroll_only'?'Non-payroll subtotal':key==='difference'&&(base.section==='PNC'||path.includes('PNC'))?'Difference (machine minus recorded)':measureLabel(key,output)],base,output);
 }else if(Array.isArray(value)){
  if(value.length===0)append(output,{...base,measure:path.join(' / '),value:'No included records',unit:''});
  value.forEach((item,index)=>walk(item,[...path,`Item ${index+1}`],base,output));
 }else{
  const last=path.at(-1)??'';
  const isGallons=(base.section==='Fuel'||path.includes('Fuel'))&&/(opening|closing|sold|delivery|delivered|short|gallons)/iu.test(last)&&typeof value==='string'&&/^-?\d+(?:\.\d+)?$/u.test(value);
  append(output,{...base,measure:path.join(' / '),value:value===null?'Missing':typeof value==='boolean'?(value?'Yes':'No'):typeof value==='string'?(names[value]??value.replace(/^(not_applicable|revision_pending|non_payroll_only|all_authorized)$/u,v=>reportLabel(v))):String(value),unit:isGallons?'US gallons':''});
 }
}
export function presentReport(revision:ReportRevision,days:readonly ReportDay[],labels?:ReadonlyMap<string,CashLabels>):ReportDocument {
 const lines:ReportLine[]=[];
 const output:PresentationOutput={lines,characters:0};
 for(const summary of revision.summary){
  const locationId=String(summary.location_id),day=days.find(d=>d.location_id===locationId);
  output.labels=labels?.get(locationId);
  const base={location:day?.location_name??'Authorized location',period:`${revision.from_date} through ${revision.through_date}`,timezone:`${String(summary.timezone)} / ${String(summary.cutoff)}`,section:'Period summary'};
  walk(summary,[],base,output);
 }
 for(const day of days){
  output.labels=labels?.get(day.location_id);
  const base={location:day.location_name,period:day.business_date,timezone:`${day.calendar.timezone} / ${day.calendar.cutoff}`};
  for(const key of ['calendar','safe_drops','payouts','pos','fuel','ebt','lottery','pnc','input_count'])walk(key==='lottery'&&day[key]===null?'Disabled for this revision':day[key],[],{...base,section:reportLabel(key)},output);
 }
 return {revision,lines};
}

// Post-#240 audit CP18: a cancelled download stops before the next page is read (the page already being read finishes).
export async function collectReportDays(revision:ReportRevision,readPage:(after:string)=>Promise<{report_id:string;items:ReportDay[];next_ordinal:string|null}>,signal?:AbortSignal):Promise<ReportDay[]>{
 const dates=(Date.parse(revision.through_date)-Date.parse(revision.from_date))/86400000+1;
 const expected=dates*revision.location_ids.length;
 if(!Number.isInteger(expected)||expected<1||expected>2562)throw Error('Report traversal unavailable.');
 let after='0';const rows:ReportDay[]=[],seen=new Set<string>();
 for(let pages=0;pages<27;pages++){
  checkCancelled(signal);
  const page=await readPage(after);
  if(page.report_id!==revision.id||page.items.length>100)throw Error('Report traversal unavailable.');
  for(const row of page.items){const key=`${row.location_id}:${row.business_date}`;if(seen.has(key)||!revision.location_ids.includes(row.location_id)||row.business_date<revision.from_date||row.business_date>revision.through_date)throw Error('Report traversal unavailable.');seen.add(key);rows.push(row);}
  if(rows.length>expected)throw Error('Report traversal unavailable.');
  if(page.next_ordinal===null){if(rows.length!==expected)throw Error('Report traversal incomplete.');return rows;}
  if(page.items.length!==100||page.next_ordinal!==String(rows.length))throw Error('Report traversal unavailable.');after=page.next_ordinal;
 }
 throw Error('Report traversal exceeds bounds.');
}

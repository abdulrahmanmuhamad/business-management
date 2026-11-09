"use client";
import { useEffect, useRef, useState, type FormEvent } from 'react';
import { preparePhotoForUpload } from '../photo-upload';
import { apiGet, apiSend, displayDateTime, displayMoney, minorUnitsToDollars, ApiRequestError, sha256Hex, idempotencyKey, type ApiRecord } from '../module-client-utils';
import { readPncReview, replaceableReports, storeTimeInput, storeTimeText, type PncReviewErrors } from '../../lib/pnc-review-form';
/** Plain wording for what the printed report covers (stored values unchanged). */
const coverageChoices=[['UNRESOLVED','Not sure yet'],['ONE_MACHINE','Our one PNC Safe, the whole period'],['PARTIAL','Only part of the period or safe'],['AMBIGUOUS','Unclear from the printout']] as const;
/** Message shown beside a field, linked to its input for screen readers. */
function FieldError({id,message}:{id:string;message:string|undefined}){return message?<span id={id} className="field-error" role="alert">{message}</span>:null;}
function reportLabel(item:ApiRecord,timezone:string):string{const f=item.fields as ApiRecord|undefined;const total=f?.total as ApiRecord|undefined;return [String(f?.report_identifier??'Report'),'ends '+storeTimeText(f?.ends_at,timezone),total?displayMoney(total):''].filter(Boolean).join(' · ');}
/** Who uploaded it, whether it replaces the current report and whether the system posted it (D-47). */
function candidateNote(item:ApiRecord):string{
 const parts:string[]=[];
 if(item.posted_automatically===true)parts.push('Posted automatically: totals matched');
 else if(item.replaces_report_id&&item.status!=='posted')parts.push('Replacement waiting for review');
 else if(item.replaces_report_id)parts.push('Replacement');
 return parts.length?' · '+parts.join(' · '):'';
}
/** Reports the system posted in the last seven days, and whether they still match the current PNC Safe Drops. */
function AutoPostList({endpoint}:{endpoint:string}){
 const [items,setItems]=useState<ApiRecord[]|null>(null);
 useEffect(()=>{let active=true;const to=new Date(),from=new Date(to.getTime()-7*86400000);const day=(d:Date)=>d.toISOString().slice(0,10);
  void apiGet<{items:ApiRecord[]}>(endpoint+'/pnc-auto-posts?from='+day(from)+'&to='+day(to)).then(page=>{if(active)setItems(page.items);}).catch(()=>{if(active)setItems(null);});
  return()=>{active=false;};},[endpoint]);
 if(items===null||items.length===0)return null;
 return <div aria-label="Posted automatically"><h3>Posted automatically (last 7 days)</h3><ul>{items.map(item=>{const total=item.report_total as ApiRecord;return <li key={String(item.report_id)}>
  {String(item.local_date)} · {String(item.report_identifier??'')} · {displayMoney(total)}{item.is_current===true?'':' · replaced'}{item.still_matches===true?' · still matches':' · Safe Drops changed since: check the comparison'}</li>;})}</ul></div>;
}
export function PncClient({locationId,timezone,canCreate,canReview,membershipId}:{locationId:string;timezone:string;canCreate:boolean;canReview:boolean;membershipId?:string|undefined}) {
 const [items,setItems]=useState<ApiRecord[]>([]),[selected,setSelected]=useState<ApiRecord|null>(null),[history,setHistory]=useState<ApiRecord[]>([]),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[denied,setDenied]=useState(false),[evidence,setEvidence]=useState<ApiRecord|null>(null),[operation,setOperation]=useState<ApiRecord|null>(null),[next,setNext]=useState<string|null>(null);
 const [assignments,setAssignments]=useState<ApiRecord[]>([]),[errors,setErrors]=useState<PncReviewErrors>({}),[replaceId,setReplaceId]=useState('');
 const generation=useRef(0),recordGeneration=useRef(0),endpoint='/api/v1/locations/'+locationId;
 const pending=useRef<{signature:string;key:string;contentKey:string;id?:string}|null>(null);
 useEffect(()=>{const listRef=generation, detailRef=recordGeneration;return()=>{listRef.current++;detailRef.current++;};},[locationId]);
 useEffect(()=>{let active=true;if(canCreate)void apiGet<{items:ApiRecord[]}>(endpoint+'/assignments?limit=100')
  .then(page=>{if(active)setAssignments(page.items.filter(item=>Array.isArray(item.responsibilities)&&item.responsibilities.includes('pnc_report')&&(!membershipId||item.subject_membership_id===membershipId)));})
  .catch(()=>{if(active)setMessage('Responsible PNC assignments are unavailable. Reload or use an authorized approver override.');});
  return()=>{active=false;};},[endpoint,canCreate,membershipId]);
 function fail(error:unknown){
 if(error instanceof ApiRequestError && [401,403,404].includes(error.status)){generation.current++;recordGeneration.current++;setDenied(true);setNext(null);setSelected(null);setItems([]);setHistory([]);setEvidence(null);setOperation(null);pending.current=null;}
 setMessage(error instanceof Error?error.message:'PNC request failed. Refresh and retry.');
 }
 async function load(append=false,preserveMessage=false){const g=++generation.current;setBusy(true);try{const page=await apiGet<{items:ApiRecord[];next_cursor:string|null}>(endpoint+'/candidates?limit=25'+(append&&next?'&cursor='+encodeURIComponent(next):''));if(g!==generation.current)return;setItems(old=>append?[...old,...page.items]:page.items);setNext(page.next_cursor);if(!preserveMessage)setMessage('');}catch(e){if(g===generation.current){
 if(append&&e instanceof ApiRequestError&&[400,409,422].includes(e.status)){recordGeneration.current++;setItems([]);setNext(null);setSelected(null);setHistory([]);setOperation(null);await load();}
 else fail(e);
 }}finally{if(g===generation.current)setBusy(false);}}
 async function inspect(item:ApiRecord){const g=++recordGeneration.current;setSelected(null);setErrors({});setHistory([]);setOperation(null);try{const value=await apiGet<ApiRecord>(endpoint+'/candidates/'+String(item.id));const versions=await apiGet<{items:ApiRecord[]}>(endpoint+'/candidates/'+String(item.id)+'/history');if(g!==recordGeneration.current)return;const processing=await apiGet<ApiRecord>(endpoint+'/candidates/'+String(item.id)+'/status');if(g!==recordGeneration.current)return;setSelected(value);setHistory(versions.items);setOperation(processing);setMessage('');}catch(e){if(g===recordGeneration.current)fail(e);}}
 async function upload(event:FormEvent<HTMLFormElement>){event.preventDefault();const data=new FormData(event.currentTarget);const chosen=[data.get('original'),data.get('original_camera')].find((item):item is File=>item instanceof File&&item.size>0);if(chosen===undefined)return;const g=generation.current;setBusy(true);try{
 // PNC reports are read by OCR, so photos keep more detail than entry photos.
 const file=await preparePhotoForUpload(chosen,3200,0.92);if(g!==generation.current)return;
 const checksum=await sha256Hex(file),signature=JSON.stringify([file.name,file.type,file.size,checksum]);if(g!==generation.current)return;
 if(!pending.current||pending.current.signature!==signature)pending.current={signature,key:idempotencyKey('pnc-original'),contentKey:idempotencyKey('pnc-content')};
 const p=pending.current;
 if(!p.id){const intake=await apiSend<ApiRecord>(endpoint+'/evidence','POST',{filename:file.name,media_type:file.type,byte_size:file.size,sha256:checksum,purpose:'pnc_report'},p.key);p.id=String(intake.id);}
 const uploaded=await fetch('/api/v1/evidence/'+p.id+'/content',{method:'PUT',headers:{'content-type':'application/octet-stream','idempotency-key':p.contentKey},body:file});
 if(!uploaded.ok){const error=await uploaded.json().catch(()=>({}));throw new ApiRequestError(typeof error.message==='string'?error.message:'Private original upload failed.',uploaded.status);}
 if(g!==generation.current)return;setEvidence({id:p.id});setMessage('Original uploaded privately. Check verification before submitting for processing.');
 }catch(e){if(g===generation.current)fail(e);}finally{if(g===generation.current)setBusy(false);}}
 async function capture(event:FormEvent<HTMLFormElement>){event.preventDefault();if(!evidence)return;const f=new FormData(event.currentTarget),g=generation.current;setBusy(true);try{
 const original=await apiGet<ApiRecord>('/api/v1/evidence/'+String(evidence.id));if(original.status!=='clean')throw Error('Original is still verifying or was rejected. Check again before submitting.');
 const replacement=String(f.get('replacement')??'').trim(),shift=String(f.get('shift')??'').trim();
 const replacedVersion=replacement?Number((await apiGet<ApiRecord>(endpoint+'/pnc-reports/'+replacement)).version):null;if(g!==generation.current)return;
 const body={evidence_id:evidence.id,evidence_version:1,shift_assignment_id:shift||null,...(!shift?{override_note:String(f.get('override'))}:{}),...(replacement?{replaces_report_id:replacement,expected_replaced_version:replacedVersion}:{})};
 const receipt=await apiSend<ApiRecord>(endpoint+'/pnc-reports','POST',body,idempotencyKey('pnc-capture'));
 if(g!==generation.current)return;setOperation(receipt);setMessage(replacement?'Replacement waiting for review. The current report stays in force until the replacement is posted; the person who uploaded the current report and the managers have been told.':'Accepted for processing. A report has not been posted.');setEvidence(null);setReplaceId('');pending.current=null;await load(false,true);
 }catch(e){if(g===generation.current)fail(e);}finally{if(g===generation.current)setBusy(false);}}
 async function status(){if(!operation)return;const g=recordGeneration.current;try{const value=await apiGet<ApiRecord>('/api/v1/operations/'+String(operation.operation_id)+'?location_id='+locationId);if(g===recordGeneration.current)setOperation(value);}catch(e){if(g===recordGeneration.current)fail(e);}}
 async function review(event:FormEvent<HTMLFormElement>){event.preventDefault();if(!selected)return;const f=new FormData(event.currentTarget),g=recordGeneration.current;
 const read=readPncReview({start:String(f.get('start')??''),end:String(f.get('end')??''),total:String(f.get('total')??''),page:String(f.get('page')??'')},timezone);
 if(!read.ok){setErrors(read.errors);setMessage('Check the highlighted fields.');return;}
 setErrors({});setBusy(true);try{
 const previous=(selected.fields as ApiRecord|undefined)?.total as ApiRecord|undefined;
 const fields={report_identifier:String(f.get('report')).trim()||null,machine_identifier:String(f.get('machine')).trim()||null,starts_at:read.startsAt,ends_at:read.endsAt,total:read.totalMinorUnits===null?null:{currency:String(previous?.currency??'USD'),minor_units:read.totalMinorUnits},coverage_evidence:{claim:f.get('coverage'),source_machine_identifiers:String(f.get('machine')).trim()?[String(f.get('machine')).trim()]:[],source_statement:String(f.get('statement')).trim()||null}};
 const refs=Object.keys(fields).map(field=>({field,page:read.page}));
 const value=await apiSend<ApiRecord>(endpoint+'/candidates/'+String(selected.id)+'/resolution','POST',{expected_version:selected.version,fields,field_evidence:refs},idempotencyKey('pnc-review'));
 if(g!==recordGeneration.current)return;setSelected(value);setMessage(value.status==='posted'?'Report posted; history retained. Reconciliation is separate.':'Needs Attention: source validation did not permit posting.');
 }catch(e){if(g===recordGeneration.current)fail(e);}finally{if(g===recordGeneration.current)setBusy(false);}}
 const fields=selected?.fields as ApiRecord|undefined,total=fields?.total as ApiRecord|undefined,replaceable=replaceableReports(items);
 return <section className="module-card" style={{overflowWrap:"anywhere"}} aria-label="PNC reports"><h2>PNC reports</h2><p>Private source reports for this location’s configured PNC Safe. Photo extraction requires review against the original. Processing and report receipt do not mean a reconciliation match.</p>
 {message&&<p role="status">{message}</p>}
 <button className="module-button module-button--secondary" disabled={busy||denied} onClick={()=>void load()}>Refresh PNC candidates</button>
 {denied&&<p role="alert">Access is unavailable. Reload the page to establish current authority.</p>}
 {canReview&&!denied&&<AutoPostList endpoint={endpoint}/>}
 {canCreate&&!denied&&<><form className="module-form" onSubmit={e=>void upload(e)}><label className="form-field"><span>PNC original</span><input name="original" type="file" accept="image/jpeg"/></label><label className="form-field"><span>Or take a photo of the report</span><input name="original_camera" type="file" accept="image/jpeg" capture="environment"/></label><button className="module-button module-button--secondary" disabled={busy}>Upload private PNC original</button></form>
 {evidence&&<form className="module-form" onSubmit={e=>void capture(e)}><label className="form-field"><span>Responsible PNC shift</span><select name="shift"><option value="">Choose a responsible shift</option>{assignments.map(item=><option key={String(item.id)} value={String(item.id)}>{displayDateTime(item.starts_at)} – {displayDateTime(item.ends_at)}</option>)}</select></label>{canReview&&<label className="form-field"><span>Approval override reason (approvers only)</span><input name="override"/></label>}{replaceable.length>0&&<label className="form-field"><span>Replace a posted report (optional)</span><select name="replacement" value={replaceId} onChange={e=>setReplaceId(e.target.value)}><option value="">No, this is a new report</option>{replaceable.map(item=><option key={String(item.matched_report_id)} value={String(item.matched_report_id)}>{reportLabel(item,timezone)}</option>)}</select></label>}<button className="module-button module-button--secondary" disabled={busy}>Submit original for processing</button></form>}</>}
 <ul>{items.map((item,index)=><li key={String(item.id)}><button className="module-button module-button--secondary" disabled={denied||busy} onClick={()=>void inspect(item)}>Candidate {index+1} — {String(item.status)}{candidateNote(item)}</button></li>)}</ul>
 {next&&<button className="module-button module-button--secondary" disabled={busy||denied} onClick={()=>void load(true)}>Load more PNC candidates</button>}
 {operation&&<div><p>Processing: {String(operation.state)}</p>{Boolean(operation.error_code)&&<p>Processing could not complete. Refresh to review current status.</p>}<button className="module-button module-button--secondary" disabled={busy||denied} onClick={()=>void status()}>Check PNC processing</button></div>}
 {selected&&<div><h3>Where this report came from</h3><p>Status: {String(selected.status)}; version {String(selected.version)}</p><p>Submitted by {String(selected.submitted_by_name??selected.submitted_by)}{selected.submitted_at?` at ${displayDateTime(selected.submitted_at)}`:''}.{candidateNote(selected)} Parser: {String(selected.parser_version)}. Evidence version {String(selected.evidence_version)}.</p><a href={'/api/v1/evidence/'+String(selected.evidence_id)+'/download'}>Download authorized original</a><p>Validation: {Array.isArray(selected.validation_reasons)&&selected.validation_reasons.length?selected.validation_reasons.map(reason=>String(reason).replaceAll('_',' ')).join('; '):'No unresolved source conflicts'}</p><dl className="detail-grid"><div><dt>Report identifier</dt><dd>{String(fields?.report_identifier??'Not read')}</dd></div><div><dt>Printed safe</dt><dd>{String(fields?.machine_identifier??'Not read')}</dd></div><div><dt>Report period (store time)</dt><dd>{storeTimeText(fields?.starts_at,timezone)} — {storeTimeText(fields?.ends_at,timezone)}</dd></div><div><dt>Report total</dt><dd>{total?displayMoney(total):'Not read'}</dd></div><div><dt>Processor</dt><dd>{String((selected.processor_actor as ApiRecord)?.kind??'Unavailable')} {String((selected.processor_actor as ApiRecord)?.id??'')}</dd></div></dl><details><summary>Source references and retained revisions</summary><ul>{(Array.isArray(selected.field_evidence)?selected.field_evidence:[]).map((ref:ApiRecord,index:number)=><li key={index}>{String(ref.field)}: page {String(ref.page)}{ref.text?' — '+String(ref.text):''}</li>)}</ul><ul>{history.map(item=><li key={String(item.version)}>Version {String(item.version)}: {String(item.status)}, {String(item.parser_version)}</li>)}</ul></details><p>Retained candidate revisions: {history.length}</p>
 {Boolean(selected.matched_report_id)&&<a href={endpoint+'/pnc-reports/'+String(selected.matched_report_id)}>Read posted report</a>}
 {canCreate&&!denied&&selected.status==='posted'&&replaceable.some(item=>item.matched_report_id===selected.matched_report_id)&&<p><button type="button" className="module-button module-button--secondary" disabled={busy} onClick={()=>{setReplaceId(String(selected.matched_report_id));setMessage('Upload the corrected photo above, then submit it. It replaces this report once it is posted.');}}>Replace this report</button></p>}
 {canReview&&!denied&&selected.status!=='posted'&&<form className="module-form" key={String(selected.id)+String(selected.version)} onSubmit={e=>void review(e)} noValidate><p>Check each value against the photo. Times are store time ({timezone}). Leave a value empty if the printout does not show it; the report then waits for review.</p>
 <label className="form-field"><span>Printed report identifier</span><input name="report" defaultValue={String(fields?.report_identifier??'')}/></label><label className="form-field"><span>Printed safe identifier</span><input name="machine" defaultValue={String(fields?.machine_identifier??'')}/></label>
 <label className="form-field"><span>Report start (store time)</span><input name="start" type="datetime-local" aria-invalid={errors.start?true:undefined} aria-describedby={errors.start?'pnc-start-error':undefined} defaultValue={storeTimeInput(fields?.starts_at,timezone)}/><FieldError id="pnc-start-error" message={errors.start}/></label>
 <label className="form-field"><span>Report end (store time)</span><input name="end" type="datetime-local" aria-invalid={errors.end?true:undefined} aria-describedby={errors.end?'pnc-end-error':undefined} defaultValue={storeTimeInput(fields?.ends_at,timezone)}/><FieldError id="pnc-end-error" message={errors.end}/></label>
 <label className="form-field"><span>Report total ($)</span><input name="total" inputMode="decimal" placeholder="0.00" aria-invalid={errors.total?true:undefined} aria-describedby={errors.total?'pnc-total-error':undefined} defaultValue={total?.minor_units==null?'':minorUnitsToDollars(String(total.minor_units))}/><FieldError id="pnc-total-error" message={errors.total}/></label>
 <label className="form-field"><span>What the report covers</span><select name="coverage" defaultValue={String((fields?.coverage_evidence as ApiRecord|undefined)?.claim??'UNRESOLVED')}>{coverageChoices.map(([value,label])=><option key={value} value={value}>{label}</option>)}</select></label>
 <label className="form-field"><span>Notes on what it covers (optional)</span><textarea name="statement" defaultValue={String((fields?.coverage_evidence as ApiRecord|undefined)?.source_statement??'')}/></label>
 <label className="form-field"><span>Page of the photo these came from</span><input required name="page" type="number" min="1" defaultValue="1" aria-invalid={errors.page?true:undefined} aria-describedby={errors.page?'pnc-page-error':undefined}/><FieldError id="pnc-page-error" message={errors.page}/></label><button className="module-button module-button--secondary" disabled={busy}>Validate source and post if valid</button></form>}
 </div>}
 </section>;
}

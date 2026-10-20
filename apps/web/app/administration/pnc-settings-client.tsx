'use client';
import {useEffect,useRef,useState,type FormEvent} from 'react';
import {apiGet,apiSend,sha256Hex,idempotencyKey,type ApiRecord} from '../module-client-utils';

export function PncSettingsClient({locationId}:{locationId:string}){
 const [settings,setSettings]=useState<ApiRecord|null>(null),[message,setMessage]=useState(''),[busy,setBusy]=useState(false),[mappingEvidence,setMappingEvidence]=useState('');
 const generation=useRef(0);const pending=useRef<{signature:string;key:string}|null>(null);
 const uploadCommand=useRef<{signature:string;key:string;contentKey:string;id?:string}|null>(null);
 const url='/api/v1/locations/'+locationId+'/pnc-settings';
 async function upload(event:FormEvent<HTMLFormElement>){event.preventDefault();const file=new FormData(event.currentTarget).get('original');if(!(file instanceof File)||!file.size)return;const g=generation.current;setBusy(true);try{
  const checksum=await sha256Hex(file),signature=JSON.stringify([file.name,file.type,file.size,checksum]);if(g!==generation.current)return;
  if(uploadCommand.current?.signature!==signature)uploadCommand.current={signature,key:idempotencyKey('pnc-mapping-original'),contentKey:idempotencyKey('pnc-mapping-content')};const command=uploadCommand.current;
  if(!command.id){const result=await apiSend<ApiRecord>('/api/v1/locations/'+locationId+'/evidence','POST',{filename:file.name,media_type:file.type,byte_size:file.size,sha256:checksum,purpose:'pnc_report'},command.key);command.id=String(result.id);}
  const response=await fetch('/api/v1/evidence/'+command.id+'/content',{method:'PUT',headers:{'content-type':'application/octet-stream','idempotency-key':command.contentKey},body:file});
  if(!response.ok)throw Error('Mapping original could not be uploaded. Check current access and retry.');
  if(g===generation.current){setMappingEvidence(command.id);setMessage('Mapping original uploaded privately. Check verification before saving the mapping.');}
 }catch(error){if(g===generation.current)setMessage(error instanceof Error?error.message:'Mapping original upload failed.');}finally{if(g===generation.current)setBusy(false);}}
 async function verify(){const g=generation.current;try{const result=await apiGet<ApiRecord>('/api/v1/evidence/'+mappingEvidence);if(g===generation.current)setMessage(result.status==='clean'?'Mapping evidence verified. Read the printed code before saving.':'Mapping evidence is '+String(result.status)+'.');}catch{if(g===generation.current)setMessage('Mapping evidence is unavailable under current authority.');}}
 useEffect(()=>{const ref=generation,g=++ref.current;void apiGet<ApiRecord>(url).then(v=>{if(g===ref.current)setSettings(v);}).catch(()=>{if(g===ref.current){setSettings(null);setMessage('PNC settings are unavailable under current authority.');}});return()=>{ref.current++;};},[url]);
 async function save(event:FormEvent<HTMLFormElement>){event.preventDefault();if(!settings)return;const g=generation.current;const f=new FormData(event.currentTarget);
 const body={expected_version:settings.version,site_name:String(f.get('site')),safe_serial:String(f.get('serial')).trim()||null,mapping_evidence_id:String(f.get('evidence')),mapping_evidence_version:Number(f.get('evidenceVersion')),approval_note:String(f.get('note'))};
 const signature=JSON.stringify(body);if(pending.current?.signature!==signature)pending.current={signature,key:idempotencyKey('pnc-settings')};
 setBusy(true);try{const result=await apiSend<ApiRecord>(url,'PUT',body,pending.current.key);if(g===generation.current){setSettings(result);pending.current=null;setMessage('PNC Site Name saved. Posted report history is retained.');}}
 catch(error){if(g===generation.current)setMessage(error instanceof Error?error.message:'PNC settings could not be saved.');}finally{if(g===generation.current)setBusy(false);}}
 return <section className="module-card"><h2>PNC location settings</h2><p>Map the printed Site Name to this location’s single PNC Safe. Use a verified private PNC original as mapping evidence. Codes are trimmed and uppercased; internal characters are preserved.</p>
 {message&&<p role="status">{message}</p>}{settings&&<><form className="module-form" onSubmit={e=>void upload(e)}><label className="form-field"><span>Mapping original</span><input required name="original" type="file" accept="image/jpeg,image/png"/></label><button className="module-button module-button--secondary" disabled={busy}>Upload mapping original</button></form>{mappingEvidence&&<button className="module-button module-button--secondary" disabled={busy} onClick={()=>void verify()}>Check mapping verification</button>}<form key={String(settings.version)+mappingEvidence} className="module-form" onSubmit={e=>void save(e)}>
 <label className="form-field"><span>PNC Site Name</span><input required name="site" maxLength={200} defaultValue={String(settings.site_name??'')}/></label>
 <label className="form-field"><span>Expected safe serial (optional)</span><input name="serial" maxLength={200} defaultValue={String(settings.safe_serial??'')}/></label>
 <label className="form-field"><span>Mapping evidence ID</span><input required name="evidence" defaultValue={mappingEvidence}/></label>
 <label className="form-field"><span>Mapping evidence version</span><input required name="evidenceVersion" type="number" min="1" defaultValue={1}/></label>
 <label className="form-field"><span>Mapping approval note</span><textarea required name="note" maxLength={2000}/></label>
 <button className="module-button" disabled={busy}>Save PNC Site Name</button></form></>}</section>;
}

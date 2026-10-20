import {spawn} from 'node:child_process';
import {isAbsolute} from 'node:path';
import {fileURLToPath} from 'node:url';
import {StringDecoder} from 'node:string_decoder';
import {parsePncDayReport} from './pnc-report-parser.js';
import type {PncImageExtraction} from '@bm/database';
export interface PncImageAdapter {readonly kind:'local_image';warm?():void;close?():Promise<void>;extract(bytes:Uint8Array,mediaType:string,signal:AbortSignal):Promise<PncImageExtraction>;}
type Region={box:number[][];text:string;score:number};
// Join detected regions along their own baselines, not OCR reading order.
export function pncOcrRows(regions:readonly Region[]):string {
 const rows:{regions:Region[];x:number;y:number;height:number;slope:number}[]=[];
 const baselines=regions.filter(r=>r.box.length===4&&r.box.every(p=>p.length===2&&p.every(Number.isFinite))&&Number(r.box[1]?.[0])-Number(r.box[0]?.[0])>100).map(r=>({y:r.box.reduce((n,p)=>n+Number(p[1]),0)/4,slope:(Number(r.box[1]?.[1])-Number(r.box[0]?.[1]))/(Number(r.box[1]?.[0])-Number(r.box[0]?.[0]))}));
 for(const r of [...regions].sort((a,b)=>(a.box[0]?.[1]??0)-(b.box[0]?.[1]??0))){
  const b=r.box;if(b.length!==4||b.some(p=>p.length!==2||p.some(n=>!Number.isFinite(n)))||r.score<0.7)continue;
  const x=(Number(b[0]?.[0])+Number(b[1]?.[0]))/2,y=b.reduce((n,p)=>n+Number(p[1]),0)/4;
  const height=(Number(b[3]?.[1])+Number(b[2]?.[1])-Number(b[0]?.[1])-Number(b[1]?.[1]))/2;
  const neighbors=baselines.filter(v=>Math.abs(v.y-y)<height*10).map(v=>v.slope).sort((a,b)=>a-b);
  const slope=neighbors[Math.floor(neighbors.length/2)]??0;
  const row=rows.find(row=>Math.abs(y-(row.y+row.slope*(x-row.x)))<Math.max(3,Math.min(height,row.height)*0.6));
  if(row)row.regions.push(r);else rows.push({regions:[r],x,y,height,slope});
 }
 return rows.sort((a,b)=>a.y-b.y).map(row=>row.regions.sort((a,b)=>Number(a.box[0]?.[0])-Number(b.box[0]?.[0])).map(r=>r.text).join(' ')).join('\n');
}
// Fixed local program. Source bytes never select code, paths or authority.
export function localPncImageAdapter(config:{pythonExecutable:string;packagesDirectory:string}):PncImageAdapter {
 if(!isAbsolute(config.pythonExecutable)||!isAbsolute(config.packagesDirectory))throw Error('PNC OCR requires absolute local Python and package paths.');
 function start(){
  const child=spawn(config.pythonExecutable,['-I','-B',fileURLToPath(new URL('../../../scripts/pnc-rapidocr.py',import.meta.url)),config.packagesDirectory],{windowsHide:true,stdio:['pipe','pipe','pipe']});
  const stop=()=>{if(child.pid!==undefined&&!child.killed&&child.exitCode===null&&child.signalCode===null)child.kill('SIGKILL');};
  let readyResolve:()=>void=()=>{},readyReject:(error:Error)=>void=()=>{},resultResolve:(value:string)=>void=()=>{},resultReject:(error:Error)=>void=()=>{};
  const ready=new Promise<void>((resolve,reject)=>{readyResolve=resolve;readyReject=reject;}),result=new Promise<string>((resolve,reject)=>{resultResolve=resolve;resultReject=reject;});
  void ready.catch(()=>{});void result.catch(()=>{});
  const decoder=new StringDecoder('utf8');let text='',size=0,initialized=false;
  function fail(){const error=Error('Local PNC OCR unavailable.');readyReject(error);resultReject(error);}
  child.stderr.resume();child.on('error',fail);child.stdin.on('error',fail);
  child.stdout.on('data',(chunk:Buffer)=>{size+=chunk.length;if(size>262144){stop();fail();return;}text+=decoder.write(chunk);if(!initialized&&text.includes('\n')){if(!text.startsWith('READY\n')){stop();fail();return;}initialized=true;text=text.slice(6);readyResolve();}});
  const closed=new Promise<void>(resolve=>child.on('close',code=>{text+=decoder.end();if(code===0&&initialized)resultResolve(text);else fail();resolve();}));
  return {child,ready,result,closed,stop};
 }
 let pending:ReturnType<typeof start>|undefined,active:ReturnType<typeof start>|undefined;
 function warm(){pending??=start();}
 return {kind:'local_image',warm,async close(){const processes=[pending,active].filter(p=>p!==undefined);pending=undefined;active=undefined;for(const p of processes)p.stop();await Promise.all(processes.map(p=>p.closed));},async extract(bytes,mediaType,signal){
  if(!['image/jpeg','image/png'].includes(mediaType))return parsePncDayReport('');
  if(active)throw Error('Local PNC OCR is busy.');warm();const process=pending;if(!process)throw Error('Local PNC OCR unavailable.');pending=undefined;active=process;
  const abort=()=>process.stop();signal.addEventListener('abort',abort,{once:true});let output:string;
  try{signal.throwIfAborted();await process.ready;signal.throwIfAborted();process.child.stdin.end(bytes);output=await process.result;}finally{signal.removeEventListener('abort',abort);process.stop();await process.closed;active=undefined;}
  const result=JSON.parse(output) as {regions:Region[];image_width:number;provenance:PncImageExtraction['provenance']};
  if(!Array.isArray(result.regions)||result.regions.length>2000||result.regions.some(r=>!Array.isArray(r.box)||typeof r.text!=='string'||r.text.length>2000||typeof r.score!=='number'))throw Error('Invalid local PNC OCR result.');
  // Supplied portrait receipts keep required printed columns inside this region;
  // discard neighboring-sheet text to the right. The original remains untouched.
  const portrait=regionsPortrait(result.regions,result.image_width);
  return {...parsePncDayReport(pncOcrRows(portrait)),...(result.provenance?{provenance:result.provenance}:{})};
 }};
}
function regionsPortrait(regions:Region[],width:number):Region[]{
 if(!Number.isFinite(width)||width<=0)throw Error('Invalid local OCR dimensions.');
 return regions.filter(r=>r.box.every(p=>Number(p[0])<=width*0.9));
}

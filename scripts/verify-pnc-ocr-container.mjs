// Run only inside the supported worker image as its runtime user, network=none.
// Mount an ignored private directory at /evidence (read-only); pipe its manifest
// (five relative JPEG/PNG filenames) through stdin. Never print source/OCR text.
import {readFile} from 'node:fs/promises';
import {resolve,relative,isAbsolute} from 'node:path';
import {localPncImageAdapter} from '/app/dist/pnc-local-ocr.js';

const totals=['206000','2654400','184000','612800','876000'];
const adapter=localPncImageAdapter({pythonExecutable:process.env.PNC_OCR_PYTHON??'',packagesDirectory:process.env.PNC_OCR_PACKAGES??''});
try{
  if(process.getuid?.()!==10001)throw Error();
  let input='';for await(const chunk of process.stdin){input+=chunk;if(input.length>8192)throw Error();}
  const names=JSON.parse(input);
  if(!Array.isArray(names)||names.length!==5)throw Error();
  for(const [index,name] of names.entries()){
    if(typeof name!=='string'||isAbsolute(name))throw Error();
    const path=resolve('/evidence',name),bounded=relative('/evidence',path);
    if(bounded.startsWith('..')||isAbsolute(bounded))throw Error();
    const type=/\.png$/iu.test(name)?'image/png':/\.jpe?g$/iu.test(name)?'image/jpeg':undefined;
    if(!type)throw Error();
    const bytes=await readFile(path);
    const result=await adapter.extract(bytes,type,AbortSignal.timeout(20000));
    if(result.fields.total?.minor_units!==totals[index]||result.fields.total.currency!=='USD')throw Error();
    // Field presence is not source verification or permission to post.
    console.log(JSON.stringify({image:index+1,total_minor_units:result.fields.total.minor_units,
      report_number_present:result.fields.report_identifier!==null,
      site_present:result.fields.machine_identifier!==null,
      start_present:result.fields.starts_at!==null,end_present:result.fields.ends_at!==null,
      authorized_source_review_required:true,provenance:result.provenance}));
  }
  // Real subprocess failures must remain generic and release the adapter.
  const invalid=localPncImageAdapter({pythonExecutable:'/missing/python',packagesDirectory:'/opt/pnc-ocr/packages'});
  try{
    let rejected=false;try{await invalid.extract(new Uint8Array([0]),'image/jpeg',AbortSignal.timeout(20000));}catch(error){rejected=error instanceof Error&&error.message==='Local PNC OCR unavailable.';}
    if(!rejected)throw Error();
  }finally{await invalid.close();}
  let rejected=false;try{await adapter.extract(new Uint8Array([0]),'image/jpeg',AbortSignal.timeout(20000));}catch(error){rejected=error instanceof Error&&error.message==='Local PNC OCR unavailable.';}
  if(!rejected)throw Error();
  const controller=new AbortController();controller.abort();
  rejected=false;try{await adapter.extract(new Uint8Array([0]),'image/jpeg',controller.signal);}catch{rejected=true;}
  if(!rejected)throw Error();
  console.log('PNC OCR container totals/failure/abort checks passed; authorized review remains required.');
}catch{
  console.error('PNC OCR container verification failed.');process.exitCode=1;
}finally{await adapter.close();}

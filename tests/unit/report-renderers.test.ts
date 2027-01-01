import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import {expect,it} from 'vitest';
import {presentReport,collectReportDays,lineCells,type ReportRevision,type ReportDay} from '../../apps/web/lib/report-presentation';
import {renderReportCsv,renderReportExcel,renderReportPdf,safeCsvCell,UnsupportedReportPdfText} from '../../apps/web/lib/report-renderers';
import {encodeCatalogCursor,parseCatalogCursor} from '../../apps/web/lib/report-catalog-cursor';
import type ExcelTypes from '../../apps/web/node_modules/exceljs';
import type {Readable} from 'node:stream';
const require=createRequire(new URL('../../apps/web/package.json',import.meta.url));
const ExcelJS=require('exceljs') as typeof ExcelTypes;
const revision:ReportRevision={id:randomUUID(),version:7,supersedes_id:null,period:'daily',from_date:'2026-01-01',through_date:'2026-01-01',location_ids:['one'],snapshot_at:'2026-01-02T00:00:00Z',generated_at:'2026-01-02T01:00:00Z',freshness:'superseded',summary:[]};
const day:ReportDay={location_id:'one',location_name:'=HYPERLINK("https://evil.invalid","North, café")\nLong location '+ 'North '.repeat(24),business_date:'2026-01-01',calendar:{timezone:'America/New_York',cutoff:'04:00',currency:'USD',currency_precision:2,starts_at:'2026-01-01T09:00:00Z',ends_at:'2026-01-02T09:00:00Z'},safe_drops:{total:{currency:'USD',minor_units:'18455751272964292607'}},payouts:{scope:'non_payroll_only',payroll:null,total:{currency:'USD',minor_units:'0'}},pos:{gross:null,void:{currency:'USD',minor_units:'0'}},fuel:[{grade_id:randomUUID(),tank_id:randomUUID(),expected_closing:'1999999999999999999.999998',over_short:'-50'}],ebt:{state:'incomplete',subtotal:{currency:'USD',minor_units:'0'},missing_shifts:1},lottery:{lottery_payouts:{difference:{currency:'USD',minor_units:'-1000'}}},pnc:[{comparison:{difference:{currency:'USD',minor_units:'-5000'}}}],input_count:3};
const document=presentReport(revision,[day]);
it('shares exact signed values, missing/zero, identities, units and independent variance meanings',()=>{
 expect(document.revision).toBe(revision);const lines=document.lines;
 for(const value of ['18455751272964292607','1999999999999999999.999998','-50','-1000','-5000','0','Missing'])expect(lines.some(line=>line.value===value)).toBe(true);
 expect(lines.find(line=>line.value==='-50')?.unit).toBe('US gallons');
 expect(lines.find(line=>line.value==='-5000')?.measure).toContain('machine minus recorded');
 expect(lines.find(line=>line.value==='-1000')?.measure).toContain('Actual minus Registered');
 expect(lines.some(line=>line.measure.includes('Grade id'))).toBe(true);
});
it.each(['=1','+1','-1000','@SUM(A1)','\t=1',' \r\n+1','\u200b=1','\u0000plain',"'=1","'literal","''two"])('neutralizes CSV formula/control/apostrophe prefix %j with reversible representation',value=>{
 expect(safeCsvCell(value)).toBe(`"'${value.replaceAll('"','""')}"`);
});
it('distinguishes a literal leading apostrophe from an added formula safety prefix',()=>{
 expect(safeCsvCell("'=1")).not.toBe(safeCsvCell('=1'));
});
it('quotes CSV commas, quotes, newlines, Unicode and exact strings without relying on numeric inference',()=>{
 const csv=renderReportCsv(document).toString('utf8');expect(csv.startsWith('\ufeff')).toBe(true);expect(csv).toContain('18455751272964292607');expect(csv).toContain('"\'-1000"');expect(csv).toContain('"\'=HYPERLINK(""https://evil.invalid"",""North, café"")\n');
 expect(safeCsvCell('')).toBe('""');expect(safeCsvCell('café, "North"\nSouth')).toBe('"café, ""North""\nSouth"');
});
it('round-trips CSV through an independent CSV parser with formula-safe business values',async()=>{
 const csvRequire=createRequire(require.resolve('exceljs'));
 const parser=csvRequire('@fast-csv/parse') as {parseString:(text:string)=>Readable};
 const stream=parser.parseString(renderReportCsv(document).toString('utf8')),rows:string[][]=[];
 for await(const row of stream)rows.push(row as string[]);
 expect(rows.every(row=>row.length===7)).toBe(true);
 const cells=rows.slice(7);expect(cells).toHaveLength(document.lines.length);
 expect(cells.map(row=>row.map(value=>value.startsWith("'")?value.slice(1):value))).toEqual(document.lines.map(lineCells));
});
it('reopens genuine XLSX and checks all business values are text cells without formula or hyperlink objects',async()=>{
 const bytes=await renderReportExcel(document);expect(bytes.subarray(0,2).toString()).toBe('PK');const workbook=new ExcelJS.Workbook();await workbook.xlsx.load(new Uint8Array(bytes).buffer);
 const sheet=workbook.getWorksheet('Operational report');expect(sheet).toBeDefined();
 expect(sheet?.views[0]).toMatchObject({state:'frozen',ySplit:1});expect(sheet?.autoFilter).toBeTruthy();
 const values:string[][]=[];sheet?.eachRow((row,index)=>{row.eachCell(cell=>{expect(cell.type).toBe(ExcelJS.ValueType.String);expect(cell.formula).toBeUndefined();expect(cell.hyperlink).toBeUndefined();});if(index>1)values.push((row.values as string[]).slice(1));});
 expect(values).toEqual(document.lines.map(lineCells));expect(values.some(row=>row.includes('18455751272964292607'))).toBe(true);
 const excelRequire=createRequire(require.resolve('exceljs')),zip=await excelRequire('jszip').loadAsync(bytes);
 expect(Object.keys(zip.files).some(name=>name.includes('externalLinks'))).toBe(false);
 for(const name of Object.keys(zip.files).filter(name=>name.endsWith('.rels')))expect(await zip.file(name).async('string')).not.toContain('TargetMode="External"');
});
it('preserves a maximum contract-size exact aggregate across ordered Excel text segments',async()=>{
 const first=document.lines[0];if(!first)throw Error('Missing report line.');
 const value='9'.repeat(131072),bytes=await renderReportExcel({...document,lines:[{...first,value}]}),workbook=new ExcelJS.Workbook();await workbook.xlsx.load(new Uint8Array(bytes).buffer);
 const segments:string[]=[];workbook.getWorksheet('Long exact text')?.eachRow((row,index)=>{if(index>1){expect(row.getCell(3).type).toBe(ExcelJS.ValueType.String);expect(String(row.getCell(3).value).length).toBeLessThanOrEqual(30000);segments.push(String(row.getCell(3).value));}});
 expect(segments.join('')).toBe(value);expect(workbook.getWorksheet('Operational report')?.getCell('F2').value).toContain('Long exact text');
});
it('fails oversized presentations instead of returning a silently truncated report',()=>{
 // Post-#240 audit CP18: an oversized report is a 413 refusal, not a server error.
 expect(()=>presentReport(revision,[{...day,location_name:'x'.repeat(10000001)}])).toThrow(expect.objectContaining({kind:'too_large'}));
});
it('produces a real multipage PDF with an embedded font and no off-page text',async()=>{
 const bytes=await renderReportPdf(document);expect(bytes.subarray(0,5).toString()).toBe('%PDF-');
 const integrationRequire=createRequire(new URL('../../packages/integrations/package.json',import.meta.url));
 const pdfjs=await import(integrationRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
 const task=pdfjs.getDocument({data:new Uint8Array(bytes),useSystemFonts:false}),pdf=await task.promise;let text='';
 try{expect(pdf.numPages).toBeGreaterThan(1);for(let n=1;n<=pdf.numPages;n++){const page=await pdf.getPage(n),content=await page.getTextContent();for(const item of content.items){if('str' in item){text+=item.str+' ';expect(item.transform[4]).toBeGreaterThanOrEqual(29);expect(item.transform[4]+item.width).toBeLessThanOrEqual(813);}}}expect(text).toContain('18455751272964292607');expect(text).toContain('1999999999999999999.999998');expect(text).toContain('Revision 7');expect(text).toContain('café');expect(text).toContain(`Page ${pdf.numPages} of ${pdf.numPages}`);}finally{await task.destroy();}
});
it.each(['North \uA7CB Depot','North 😀 Depot','North 漢 Depot','North \u0378 Depot','North \u0000 Depot'])('explicitly rejects absent glyphs including the independent QA reproduction %j',async name=>{
 await expect(renderReportPdf(presentReport(revision,[{...day,location_name:name}]))).rejects.toBeInstanceOf(UnsupportedReportPdfText);
 // Export failure does not change the authorized representation or other formats.
 expect(renderReportCsv(presentReport(revision,[{...day,location_name:name}])).toString()).toContain(name);
});
it.each(['location','period','timezone','section','measure','value','unit'] as const)('preflights shared renderer text in %s, even on the last row',async field=>{
 const first=document.lines[0];if(!first)throw Error('Missing report line.');
 await expect(renderReportPdf({...document,lines:[...document.lines,{...first,[field]:'unsupported \uA7CB'}]})).rejects.toBeInstanceOf(UnsupportedReportPdfText);
});
it.each(['café Ångström Łódź Œuvre Straße ẞ ǅ ǽ', 'cafe\u0301 A\u030Angstro\u0308m', 'Αθήνα Ελληνικά Москва Й ё', 'North “café” — Δепо '+ 'ÉŁ '.repeat(40)+'Depot'])('embeds supported mixed/long text and preserves canonical diacritics %j',async name=>{
 const bytes=await renderReportPdf(presentReport(revision,[{...day,location_name:name}]));
 expect(bytes.toString('latin1')).toContain('/FontFile2');
 const pdfRequire=createRequire(new URL('../../packages/integrations/package.json',import.meta.url)),pdfjs=await import(pdfRequire.resolve('pdfjs-dist/legacy/build/pdf.mjs'));
 const task=pdfjs.getDocument({data:new Uint8Array(bytes),useSystemFonts:false}),pdf=await task.promise;let text='';
 try{for(let n=1;n<=pdf.numPages;n++){const page=await pdf.getPage(n),content=await page.getTextContent();for(const item of content.items){if('str' in item){text+=item.str;expect(item.str).not.toContain('\u0000');expect(item.transform[4]).toBeGreaterThanOrEqual(29);expect(item.transform[4]+item.width).toBeLessThanOrEqual(813);expect(item.transform[5]).toBeGreaterThanOrEqual(item.str.startsWith('Operational report · Revision')?15:42);expect(item.transform[5]).toBeLessThanOrEqual(page.view[3]-29);}}}
  expect(text.normalize('NFC')).toContain(name.normalize('NFC'));for(const value of ['18455751272964292607','1999999999999999999.999998','-1000','-5000','Revision 7'])expect(text).toContain(value);
 }finally{await task.destroy();}
});
it('requires complete immutable day traversal and rejects partial, duplicate, foreign and switched revisions',async()=>{
 const r={...revision,period:'custom',through_date:'2026-04-11'},rows=Array.from({length:101},(_,i)=>({...day,business_date:new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10)}));
 const page=async(after:string)=>({report_id:r.id,items:rows.slice(Number(after),Number(after)+100),next_ordinal:after==='0'?'100':null});
 expect(await collectReportDays(r,page)).toEqual(rows);
 await expect(collectReportDays(r,async()=>({report_id:r.id,items:rows.slice(0,100),next_ordinal:null}))).rejects.toThrow('incomplete');
 await expect(collectReportDays(revision,async()=>({report_id:randomUUID(),items:[day],next_ordinal:null}))).rejects.toThrow();
 await expect(collectReportDays(revision,async()=>({report_id:revision.id,items:[{...day,location_id:'foreign'}],next_ordinal:null}))).rejects.toThrow();
 await expect(collectReportDays(r,async()=>({report_id:r.id,items:Array(100).fill(day),next_ordinal:'100'}))).rejects.toThrow();
});
it('encrypts catalog continuation identity and enforces actor/filter/collection binding and expiry',()=>{
 const secret='x'.repeat(40),id=randomUUID(),cursor=encodeCatalogCursor(secret,'actor:session:location:history',id);
 expect(cursor).not.toContain(id);expect(parseCatalogCursor(secret,'actor:session:location:history',cursor)?.lastId).toBe(id);
 expect(parseCatalogCursor(secret,'other',cursor)).toBeNull();expect(parseCatalogCursor(secret,'actor:session:location:history',cursor+'x')).toBeNull();
 expect(()=>encodeCatalogCursor(secret,'scope',id,Date.now()-1)).toThrow();
});

// Post-#240 audit CP18: aborting after the first page stops before the next page is read.
it('stops reading report pages once the download is cancelled',async()=>{
 const r={...revision,period:'custom',through_date:'2026-04-11'},rows=Array.from({length:101},(_,i)=>({...day,business_date:new Date(Date.UTC(2026,0,i+1)).toISOString().slice(0,10)}));
 const controller=new AbortController();let reads=0;
 const page=async(after:string)=>{reads+=1;controller.abort();return {report_id:r.id,items:rows.slice(Number(after),Number(after)+100),next_ordinal:after==='0'?'100':null};};
 await expect(collectReportDays(r,page,controller.signal)).rejects.toMatchObject({kind:'cancelled'});
 expect(reads).toBe(1);
});
// Owner, 31 Dec 2026 (migration 293): categories a store added, and standard ones it renamed.
it('lists categories a store added by their own names, and uses its names for the standard ones',()=>{
 const money=(minor_units:string)=>({currency:'USD',minor_units}),own={...day,safe_drops:{pnc:money('1'),regular:money('2'),liquid:money('3'),categories:{'Change fund':money('30000')},total:money('30006')},
  payouts:{scope:'all_authorized',cash:money('205000'),check:money('0'),vendor:money('7'),owner_expense:money('8'),payroll:money('9'),categories:{ATM:money('205000'),liquid:money('4')},total:money('205028')}} as unknown as ReportDay;
 const labels=new Map([['one',{pnc_safe:'PNC Safe',reg_safe:'Weekend money',liquid_cash:'Ones',vendor:'Supplier',payroll:'Employee payment',owner_expense:'House'}]]);
 const said=presentReport(revision,[own],labels).lines.filter(line=>['Safe Drops','Payouts'].includes(line.section)).map(line=>[line.measure,line.value]);
 expect(said).toEqual(expect.arrayContaining([['Weekend money','2'],['Ones','3'],['Categories / Change fund','30000'],['Supplier','7'],['House','8'],['Categories / ATM','205000'],['Categories / liquid','4']]));
 expect(said.some(([measure])=>measure==='Employee payment')).toBe(false);
});

import ExcelJS from 'exceljs';
import PDFDocument from 'pdfkit';
import {join} from 'node:path';
import {existsSync} from 'node:fs';
import type {Readable} from 'node:stream';
import {lineCells,reportColumns,reportIdentity,type ReportDocument} from './report-presentation';

// Every cell is quoted. An apostrophe prefix safely represents formula-like
// text, including controls/whitespace before a dangerous prefix. CSV readers
// can remove that one prefix; use XLSX for guaranteed exact typed preservation.
export function safeCsvCell(value:string):string {
 const safe=value.startsWith("'")||/^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(value)||/^[\p{Cc}\p{Cf}]/u.test(value)?`'${value}`:value;
 return `"${safe.replaceAll('"','""')}"`;
}
export function renderReportCsv(document:ReportDocument):Buffer {
 const rows=[...reportIdentity(document.revision).map(line=>[line]),[...reportColumns],...document.lines.map(lineCells)];
 return Buffer.from('\ufeff'+rows.map(row=>Array.from({length:reportColumns.length},(_,index)=>safeCsvCell(row[index]??'')).join(',')).join('\r\n')+'\r\n','utf8');
}
export async function renderReportExcel(document:ReportDocument):Promise<Buffer> {
 const workbook=new ExcelJS.Workbook();workbook.creator='Business Management';
 const info=workbook.addWorksheet('Report context');
 for(const line of reportIdentity(document.revision))info.addRow([line]);
 info.addRow(['Exact values are text, with explicit units. No spreadsheet calculations. CSV formula-like cells use an apostrophe prefix; CSV applications may infer numbers.']);
 info.getColumn(1).width=110;info.eachRow(row=>{row.alignment={wrapText:true,vertical:'top'};row.height=45;});
 const sheet=workbook.addWorksheet('Operational report',{views:[{state:'frozen',ySplit:1}],pageSetup:{orientation:'landscape',fitToPage:true,fitToWidth:1,fitToHeight:0,printTitlesRow:'1:1'}});
 sheet.addRow([...reportColumns]);
 let longText:ExcelJS.Worksheet|undefined;
 document.lines.forEach((line,index)=>sheet.addRow(lineCells(line).map((value,column)=>{
  if(value.length<=30000)return value;
  if(!longText){longText=workbook.addWorksheet('Long exact text',{views:[{state:'frozen',ySplit:1}]});longText.addRow(['Operational report cell','Part in order','Exact text segment (concatenate without separators)']);longText.columns.forEach(col=>{col.width=40;});}
  const reference=`${String.fromCharCode(65+column)}${index+2}`;
  for(let offset=0,part=1;offset<value.length;part++){
   let end=Math.min(value.length,offset+30000);const last=value.charCodeAt(end-1);if(last>=0xd800&&last<=0xdbff)end--;
   const row=longText.addRow([reference,String(part),value.slice(offset,end)]);row.eachCell(cell=>{cell.numFmt='@';});offset=end;
  }
  return `Exact text exceeds one Excel cell. See Long exact text, cell ${reference}; concatenate its ordered segments without separators.`;
 })));
 [30,25,35,24,55,48,22].forEach((width,index)=>{sheet.getColumn(index+1).width=width;});
 sheet.autoFilter={from:'A1',to:`G${sheet.rowCount}`};
 sheet.eachRow((row,index)=>{row.alignment={vertical:'top',wrapText:true};row.eachCell(cell=>{cell.numFmt='@';if(typeof cell.value!=='string')throw Error('Invalid report cell.');});if(index===1){row.font={bold:true,color:{argb:'FFFFFFFF'}};row.fill={type:'pattern',pattern:'solid',fgColor:{argb:'FF164A52'}};}});
 return Buffer.from(await workbook.xlsx.writeBuffer());
}
export class UnsupportedReportPdfText extends Error {
 constructor(){super('PDF text is unsupported.');this.name='UnsupportedReportPdfText';}
}
// PDFKit 0.17.2's selected embedded font exposes its actual fontkit font.
// Inspect that same font, rather than guessing coverage from Unicode scripts or
// resolving a second font that might differ from the one embedded in the PDF.
interface EmbeddedReportFont {
 font:{hasGlyphForCodePoint:(point:number)=>boolean;layout:(text:string)=>{glyphs:{id:number}[]}};
}
function preflightPdfText(doc:PDFKit.PDFDocument,document:ReportDocument){
 const selected=(doc as PDFKit.PDFDocument&{_font:EmbeddedReportFont})._font;
 const values=new Set([...reportIdentity(document.revision),'Section','Measure / coverage','Exact value','Unit',
  `Operational report · Revision ${document.revision.version} · Page 0123456789 of`,
  ...document.lines.flatMap(line=>[line.location,`${line.period} · ${line.timezone}`,line.section,line.measure,line.value,line.unit])]);
 for(const value of values){
  // Newlines are layout boundaries, not glyphs. Do not normalize, strip accents,
  // replace punctuation or silently discard unsupported controls/characters.
  for(const segment of value.split('\n')){
   if(/[\p{Cc}\p{Cf}]/u.test(segment))throw new UnsupportedReportPdfText();
   for(const character of segment){const point=character.codePointAt(0);if(point===undefined||!selected.font.hasGlyphForCodePoint(point))throw new UnsupportedReportPdfText();}
   if(selected.font.layout(segment).glyphs.some(glyph=>glyph.id===0))throw new UnsupportedReportPdfText();
  }
 }
}
export async function renderReportPdf(document:ReportDocument):Promise<Buffer> {
 const doc=new PDFDocument({size:'A4',layout:'landscape',margin:30,bufferPages:true,info:{Title:'Operational report',Author:'Business Management'}});
 // Bundled OFL font, included explicitly in Next standalone tracing. No system
 // fonts or globally installed renderer are needed in production.
 const font=join(process.cwd(),'assets/report-font/NotoSans.ttf');
 doc.registerFont('Report',existsSync(font)?font:join(process.cwd(),'apps/web/assets/report-font/NotoSans.ttf')).font('Report');
 try{preflightPdfText(doc,document);}catch(error){(doc as unknown as Readable).destroy();throw error;}
 const result=new Promise<Buffer>((resolve,reject)=>{const buffers:Buffer[]=[];doc.on('data',(chunk:Buffer)=>buffers.push(chunk));doc.on('end',()=>resolve(Buffer.concat(buffers)));doc.on('error',reject);});
 const widths=[120,310,240,111],left=30,pageBottom=doc.page.height-42;
 let y=30;
 const text=(value:string,x:number,top:number,width:number,size=8)=>{doc.fontSize(size).fillColor('#18333b').text(value,x,top,{width,lineGap:1});};
 for(const [index,line] of reportIdentity(document.revision).entries()){
  const size=index===0?17:9,height=doc.fontSize(size).heightOfString(line,{width:780,lineGap:1});text(line,left,y,780,size);y+=height+5;
 }
 y+=8;
 const header=()=>{let x=left;doc.rect(left,y,781,25).fill('#e6f0ef');['Section','Measure / coverage','Exact value','Unit'].forEach((heading,index)=>{text(heading,x+4,y+3,(widths[index]??80)-8,8);x+=widths[index]??80;});y+=29;};
 let context='';
 const contextHeading=(heading:string)=>{doc.fontSize(10).text(heading,left,y,{width:781,lineGap:1});y=doc.y+8;header();};
 for(const line of document.lines){
  const identity=`${line.location}\n${line.period} · ${line.timezone}`;
  if(identity!==context){if(y+80>pageBottom){doc.addPage();y=30;}context=identity;contextHeading(context);}
  const cells=[line.section,line.measure,line.value,line.unit];
  // Measure with the same PDFKit wrapping options used to draw. Width-only
  // estimates miss word wrapping and can otherwise overlap subsequent rows.
  const heightOf=(value:string,index:number)=>doc.fontSize(8).heightOfString(value,{width:(widths[index]??80)-8,lineGap:1});
  const fullHeight=Math.max(...cells.map(heightOf))+8;
  if(y+fullHeight>pageBottom&&fullHeight<350){doc.addPage();y=30;contextHeading(context);}
  const remaining=[...cells];
  while(remaining.some(value=>value.length>0)){
   if(y+17>pageBottom){doc.addPage();y=30;contextHeading(context);}
   const available=pageBottom-y-8;
   const chunks=remaining.map((value,index)=>{
    if(heightOf(value,index)<=available)return value;
    const chars=Array.from(value);let low=0,high=chars.length;
    while(low<high){const mid=Math.ceil((low+high)/2);if(heightOf(chars.slice(0,mid).join(''),index)<=available)low=mid;else high=mid-1;}
    return chars.slice(0,low).join('');
   });
   if(chunks.every(value=>!value)){doc.addPage();y=30;contextHeading(context);continue;}
   const height=Math.max(...chunks.map(heightOf))+8;let x=left;
   chunks.forEach((chunk,index)=>{text(chunk,x+4,y+3,(widths[index]??80)-8);remaining[index]=(remaining[index]??'').slice(chunk.length);x+=widths[index]??80;});
   doc.strokeColor('#dce5e4').moveTo(left,y+height).lineTo(811,y+height).stroke();y+=height;
  }
 }
 const range=doc.bufferedPageRange();
 for(let index=0;index<range.count;index++){doc.switchToPage(index);const bottom=doc.page.margins.bottom;doc.page.margins.bottom=0;doc.fontSize(8).text(`Operational report · Revision ${document.revision.version} · Page ${index+1} of ${range.count}`,30,doc.page.height-27,{width:780,lineBreak:false});doc.page.margins.bottom=bottom;}
 doc.end();return result;
}

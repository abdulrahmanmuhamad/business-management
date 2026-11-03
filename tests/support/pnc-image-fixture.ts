import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
// Resolve the worker's declared image dependency; the test root does not borrow
// Next's transitive copy. This image is authored synthetic text, never an oracle photo.
type Image={png():Image;jpeg(options?:{quality:number}):Image;composite(layers:{input:Buffer;left:number;top:number}[]):Image;toBuffer():Promise<Buffer>};
const sharp=createRequire(new URL('../../apps/worker/package.json',import.meta.url))('sharp') as (input:Buffer|{text:{text:string;font:string;fontfile:string;dpi:number;rgba:boolean}}|{create:{width:number;height:number;channels:3;background:string}})=>Image;
const codeFont=fileURLToPath(new URL('../fixtures/fonts/LiberationMono-Regular.ttf',import.meta.url));
const proseFont=fileURLToPath(new URL('../fixtures/fonts/LiberationSans-Regular.ttf',import.meta.url));
export async function syntheticPncImage(site='TEST_SITE',report='D000012',amount='1234.56',format:'png'|'jpeg'='png') {
 const lines=['Day Report 999','*** CLOSING REPORT TOTALS COMPLETE ***',`Site Name: ${site}`,'Safe Serial Number: TEST_SERIAL',
 'Report Printed: Thu Oct 15 09:10:12 2026','Period Started: Tue Oct 13 22:00:00 2026','Period Ended: Wed Oct 14 22:00:00 2026',
 `Report Number: ${report}`,'Cashier: TEST','Total: 999.00','Day Totals:','Cassette Cash: 666.00',`Total: ${amount}`,'Sales: 333.00','Change use by cashier','All 9999.00'];
 // An explicit, vendored font avoids platform Arial substitution. Render each
 // line through Sharp/Pango so punctuation descenders are not SVG font fallbacks.
 const layers=await Promise.all(lines.map(async(text,i)=>{
  const code=/^(Site Name|Safe Serial Number):/u.test(text);
  return {input:await sharp({text:{text:text.replaceAll('&','&amp;').replaceAll('<','&lt;').replaceAll('>','&gt;'),font:code?'Liberation Mono 36':'Liberation Sans 36',fontfile:code?codeFont:proseFont,dpi:72,rgba:true}}).png().toBuffer(),left:50,top:30+i*60};
 }));
 return sharp({create:{width:1400,height:1100,channels:3,background:'white'}}).composite(layers)[format]().toBuffer();
}

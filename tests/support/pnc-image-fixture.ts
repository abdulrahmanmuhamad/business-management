import {createRequire} from 'node:module';
// Resolve the worker's declared image dependency; the test root does not borrow
// Next's transitive copy. This image is authored synthetic text, never an oracle photo.
const sharp=createRequire(new URL('../../apps/worker/package.json',import.meta.url))('sharp') as (bytes:Buffer)=>{png():{toBuffer():Promise<Buffer>}};
export async function syntheticPncImage(site='TEST_SITE',report='D000012',amount='1234.56') {
 const lines=['Day Report 999','*** CLOSING REPORT TOTALS COMPLETE ***',`Site Name: ${site}`,'Safe Serial Number: TEST_SERIAL',
 'Report Printed: Thu Oct 15 09:10:12 2026','Period Started: Tue Oct 13 22:00:00 2026','Period Ended: Wed Oct 14 22:00:00 2026',
 `Report Number: ${report}`,'Cashier: TEST','Total: 999.00','Day Totals:','Cassette Cash: 666.00',`Total: ${amount}`,'Sales: 333.00','Change use by cashier','All 9999.00'];
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="1400" height="1100"><rect width="100%" height="100%" fill="white"/>'+lines.map((text,i)=>`<text x="50" y="${60+i*60}" font-family="Arial" font-size="30" fill="black">${text}</text>`).join('')+'</svg>';
 return sharp(Buffer.from(svg)).png().toBuffer();
}

import type { PncImageExtraction } from '@bm/database';

function distance(a:string,b:string):number{let row=Array.from({length:b.length+1},(_,i)=>i);for(let i=0;i<a.length;i++){const next=[i+1];for(let j=0;j<b.length;j++)next.push(Math.min(Number(next[j])+1,Number(row[j+1])+1,Number(row[j])+(a[i]===b[j]?0:1)));row=next;}return Number(row[b.length]);}
function receiptLabel(line:string):string{
 const separated=/^(Period\s*Ended|Period\s*Started|Report\s*Number)\s+([^:].*)$/u.exec(line);
 if(separated){const label=(separated[1]??'').replace(/\s/gu,'');return label.replace(/^(Period|Report)/u,'$1 ')+': '+separated[2];}
 const colon=/^([^:：]{3,35})[:：]\s*(.*)$/u.exec(line);
 if(!colon)return line;
 const label=(colon[1]??'').replace(/\s/gu,'').toLowerCase();
 // Structural OCR tolerance never changes a site code, serial, identifier or amount.
 for(const name of ['Site Name','Safe Serial Number','Period Started','Period Ended','Report Number','Day Totals','Cashier']){
  const expected=name.replaceAll(' ','').toLowerCase();
  if(distance(label,expected)<=(expected.length>=9?2:1))return (name+': '+(colon[2]??'')).trim();
 }
 return line;
}

// Deliberately narrow: this receipt format prints US local dates and no timezone.
// Each endpoint is independently resolved in the owner-confirmed Baltimore zone.
export function baltimoreReceiptInstant(value:string):string|null {
 const compact=value.replace(/\s/gu,'').replace(/^Fr1/u,'Fri').replace(/[0O]c[1!t]/u,'Oct');
 const match=/^(Sun|Mon|Tue|Wed|Thu|Fri|Sat)(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)(\d{2})(22:00:00)(\d{4})$/u.exec(compact);
 if(!match)return null;
 const month='Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ').indexOf(match[2] as string)+1;
 const local=`${match[5]}-${String(month).padStart(2,'0')}-${match[3]}T22:00:00`;
 const base=Date.parse(local+'Z');
 if(!Number.isFinite(base))return null;
 const formatter=new Intl.DateTimeFormat('en-US',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',second:'2-digit',hourCycle:'h23',weekday:'short'});
 const matches=[4,5].map(offset=>new Date(base+offset*3600000)).filter(date=>{
  const p=Object.fromEntries(formatter.formatToParts(date).map(x=>[x.type,x.value]));
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`===local&&p.weekday===match[1];
 });
 return matches.length===1?(matches[0]?.toISOString()??null):null;
}

export function parsePncDayReport(rawText:string):PncImageExtraction {
 const rawLines=rawText.split(/\r?\n/u).map(line=>line.trim().replace(/\s+/gu,' ')).filter(Boolean);
 const lines=rawLines.map(receiptLabel),originals=new Map(lines.map((line,index)=>[line,rawLines[index]??line]));
 const refs:{field:string;page:number;text:string}[]=[];const reasons:string[]=[];
 function single(field:string,pattern:RegExp):string|null {
  const hits=lines.map(line=>({line,match:pattern.exec(line)})).filter(x=>x.match);
  if(hits.length!==1){reasons.push('unreadable_'+field);return null;}
  const hit=hits[0];if(!hit)return null;
  refs.push({field,page:1,text:(originals.get(hit.line)??hit.line).slice(0,1000)});return hit.match?.[1]??null;
 }
 const headers=lines.map(l=>l.toUpperCase().replace(/[^A-Z]/gu,''));
 const closing=headers.some(l=>l.includes('CLOSINGREPORT')||distance(l,'CLOSINGREPORT')<=2||/CLOS[A-Z]{1,4}REPORT/u.test(l));
 const complete=headers.some(l=>l.includes('TOTALSCOMPLETE')||distance(l,'TOTALSCOMPLETE')<=2||/TOT[A-Z]{2,5}COMPLETE/u.test(l));
 const format=closing&&complete;
 const site=single('machine_identifier',/^Site Name\s*:\s*([A-Z0-9][A-Z0-9_-]{0,199})$/u);
 const serial=single('safe_serial',/^Safe Serial Number\s*:\s*([A-Z0-9][A-Z0-9_-]{0,199})$/u);
 const report=single('report_identifier',/^Report Number\s*:\s*(D[0-9]{6,})$/u);
 const startText=single('starts_at',/^Period Started\s*:\s*(.+)$/u),endText=single('ends_at',/^Period Ended\s*\+?\s*:\s*(.+)$/u);
 let start=startText?baltimoreReceiptInstant(startText):null,end=endText?baltimoreReceiptInstant(endText):null;
 if(!start||!end||start>=end){
  // A curled receipt can put a printed date on the neighbouring row. Accept the header's two exact
  // 22:00:00 dates only when there are exactly two and they are one day apart; never guess otherwise.
  const found=headerPeriod(lines);
  if(found){
   start=found.start;end=found.end;
   for(const field of ['starts_at','ends_at'] as const){const i=reasons.indexOf('unreadable_'+field);if(i>=0)reasons.splice(i,1);refs.push({field,page:1,text:found.text.slice(0,1000)});}
  }else{start=null;end=null;reasons.push('invalid_period');}
 }
 const markers=lines.map((line,i)=>/^Day Totals\s*:$/u.test(line)?i:-1).filter(i=>i>=0);
 let minor:string|null=null;
 if(markers.length===1){
  const section=lines.slice((markers[0] as number)+1);const stop=section.findIndex(l=>/^(Change use by cashier|Cashier\s*:|BILLS ACCEPTED|Envelope Detail)/u.test(l));
  const rows=(stop<0?section:section.slice(0,stop)).filter(l=>/^Total\b/u.test(l));
  if(rows.length===1){const m=/^Total\s*:?\s*(0|[1-9][0-9]*)\.\s*([0-9]{2})$/u.exec(rows[0] as string);
   if(m){const n=BigInt(m[1] as string)*100n+BigInt(m[2] as string);if(n<=9223372036854775807n){minor=n.toString();refs.push({field:'total',page:1,text:'Day Totals / '+rows[0]});}}
  }
 }
 if(!minor)reasons.push('unreadable_total');if(!format)reasons.push('unsupported_format');
 const cashiers=format&&minor!==null&&markers.length===1?cashierTotals(lines.slice(0,markers[0] as number),BigInt(minor)):[];
 // Unknown layouts cannot contribute authoritative-looking fields.
 const fields={report_identifier:format?report:null,machine_identifier:format?site:null,starts_at:format?start:null,ends_at:format?end:null,
  total:format&&minor!==null?{currency:'USD',minor_units:minor}:null,
  coverage_evidence:{claim:'UNRESOLVED' as const,source_machine_identifiers:format&&site?[site]:[],source_statement:null}};
 return {fields,field_evidence:refs,safe_serial:serial,raw_text:rawText,reasons:[...new Set(reasons)],cashiers};
}

function headerPeriod(lines:readonly string[]):{start:string;end:string;text:string}|null {
 const cut=lines.findIndex(l=>/^(Cashier\s*:|Day Totals\s*:)/u.test(l));
 const header=lines.slice(0,cut<0?lines.length:cut);
 // Both labels must be printed; the dates must appear in print order (start, then end).
 if(!header.some(l=>/^Period\s*Started/u.test(l))||!header.some(l=>/^Period\s*Ended/u.test(l)))return null;
 const pattern=/(Sun|Mon|Tue|Wed|Thu|Fr[i1]|Sat)(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|[0O]c[1!t]|Nov|Dec)([0-9]{2})(22:00:00)([0-9]{4})/gu;
 const instants:string[]=[];const texts:string[]=[];
 for(const line of header){for(const m of line.replace(/\s/gu,'').matchAll(pattern)){const at=baltimoreReceiptInstant(m[0]);if(at&&!instants.includes(at)){instants.push(at);texts.push(line);}}}
 const [a,b,...rest]=instants;
 if(!a||!b||rest.length>0||a>=b)return null;
 const hours=(Date.parse(b)-Date.parse(a))/3600000;
 return hours>=23&&hours<=25?{start:a,end:b,text:texts.join(' / ')}:null;
}

// Each "Cashier: NAME" section above Day Totals has one Total. Kept only when every section is
// readable, names are distinct and the sections add up to the Day Totals total; otherwise none.
function cashierTotals(lines:readonly string[],dayTotal:bigint):{name:string;minor_units:string}[] {
 const starts=lines.map((line,i)=>({i,m:/^Cashier\s*:\s*([A-Za-z0-9][A-Za-z0-9 ._-]{0,39})$/u.exec(line)})).filter(x=>x.m);
 const found:{name:string;minor_units:string}[]=[];
 for(const [k,start] of starts.entries()){
  const section=lines.slice(start.i+1,starts[k+1]?.i??lines.length).filter(l=>/^Total\b/u.test(l));
  if(section.length!==1)return [];
  const m=/^Total\s*:?\s*(0|[1-9][0-9]{0,15})\.\s*([0-9]{2})$/u.exec(section[0] as string);
  if(!m)return [];
  // OCR can join a column value onto the name row ("AHMED 0"): drop trailing numbers.
  found.push({name:(start.m?.[1]??'').replace(/(\s+[0-9.,%]+)+$/u,'').trim().toUpperCase(),minor_units:(BigInt(m[1] as string)*100n+BigInt(m[2] as string)).toString()});
 }
 if(found.length===0||found.length>20||new Set(found.map(c=>c.name)).size!==found.length)return [];
 return found.reduce((n,c)=>n+BigInt(c.minor_units),0n)===dayTotal?found:[];
}

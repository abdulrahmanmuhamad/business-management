import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
const domain='bm:operational-report-page:v1',ttl=15*60*1000;
function key(secret:string){if(Buffer.byteLength(secret)<32)throw TypeError('Cursor secret unavailable.');return createHash('sha256').update(domain).update('\0').update(secret).digest();}
export interface ReportCursor {readonly afterOrdinal:string;readonly expiresAt:number}
export function encodeReportCursor(secret:string,scope:string,state:ReportCursor,now=Date.now()):string{
 if(!/^[1-9][0-9]{0,18}$/u.test(state.afterOrdinal)||!Number.isSafeInteger(state.expiresAt)||state.expiresAt<=now||state.expiresAt>now+ttl)throw TypeError('Invalid cursor.');
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(secret),iv);cipher.setAAD(Buffer.from(domain));
 const ciphertext=Buffer.concat([cipher.update(JSON.stringify({scope,afterOrdinal:state.afterOrdinal,expiresAt:state.expiresAt}),'utf8'),cipher.final()]);
 return ['v1',iv.toString('base64url'),ciphertext.toString('base64url'),cipher.getAuthTag().toString('base64url')].join('.');
}
export function parseReportCursor(token:string,secret:string,scope:string,now=Date.now()):ReportCursor|null{
 if(token.length>2000)return null;
 try{
  const parts=token.split('.');if(parts.length!==4||parts[0]!=='v1'||parts.slice(1).some(p=>!/^[a-zA-Z0-9_-]+$/u.test(p)))return null;
  const iv=Buffer.from(parts[1]??'','base64url'),ciphertext=Buffer.from(parts[2]??'','base64url'),tag=Buffer.from(parts[3]??'','base64url');
  if(iv.length!==12||tag.length!==16||[iv,ciphertext,tag].some((p,i)=>p.toString('base64url')!==parts[i+1]))return null;
  const decipher=createDecipheriv('aes-256-gcm',key(secret),iv);decipher.setAAD(Buffer.from(domain));decipher.setAuthTag(tag);
  const data=JSON.parse(Buffer.concat([decipher.update(ciphertext),decipher.final()]).toString('utf8')) as Record<string,unknown>;
  if(data===null||Array.isArray(data)||Object.keys(data).length!==3||data.scope!==scope||typeof data.afterOrdinal!=='string'||!/^[1-9][0-9]{0,18}$/u.test(data.afterOrdinal)||typeof data.expiresAt!=='number'||!Number.isSafeInteger(data.expiresAt)||data.expiresAt<=now||data.expiresAt>now+ttl)return null;
  return {afterOrdinal:data.afterOrdinal,expiresAt:data.expiresAt};
 }catch{return null;}
}

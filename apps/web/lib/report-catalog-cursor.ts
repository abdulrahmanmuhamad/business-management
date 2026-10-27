import {createCipheriv,createDecipheriv,createHash,randomBytes} from 'node:crypto';
const domain='bm:report-catalog:v1',ttl=900000;
const uuid=/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const key=(secret:string)=>{if(Buffer.byteLength(secret)<32)throw Error('Cursor secret unavailable.');return createHash('sha256').update(domain).update(secret).digest();};
export function encodeCatalogCursor(secret:string,scope:string,lastId:string,expiresAt=Date.now()+ttl){
 if(!uuid.test(lastId)||expiresAt<=Date.now())throw Error('Invalid cursor.');
 const iv=randomBytes(12),cipher=createCipheriv('aes-256-gcm',key(secret),iv);cipher.setAAD(Buffer.from(domain));
 const data=Buffer.concat([cipher.update(JSON.stringify({scope,lastId,expiresAt})),cipher.final()]);
 return [iv,data,cipher.getAuthTag()].map(b=>b.toString('base64url')).join('.');
}
export function parseCatalogCursor(secret:string,scope:string,token:string):{lastId:string;expiresAt:number}|null{
 try{
  if(token.length>2000) return null;
  const parts=token.split('.');if(parts.length!==3||parts.some(p=>! /^[a-zA-Z0-9_-]+$/u.test(p)))return null;
  const buffers=parts.map(p=>Buffer.from(p,'base64url'));if(buffers.some((b,i)=>b.toString('base64url')!==parts[i]))return null;
  const [iv,data,tag]=buffers;if(!iv||!data||!tag||iv.length!==12||tag.length!==16)return null;
  const decipher=createDecipheriv('aes-256-gcm',key(secret),iv);decipher.setAAD(Buffer.from(domain));decipher.setAuthTag(tag);
  const parsed=JSON.parse(Buffer.concat([decipher.update(data),decipher.final()]).toString('utf8')) as {scope:string;lastId:string;expiresAt:number};
  return parsed&&Object.keys(parsed).length===3&&parsed.scope===scope&&typeof parsed.lastId==='string'&&uuid.test(parsed.lastId)&&Number.isSafeInteger(parsed.expiresAt)&&parsed.expiresAt>Date.now()&&parsed.expiresAt<=Date.now()+ttl?{lastId:parsed.lastId,expiresAt:parsed.expiresAt}:null;
 }catch{return null;}
}

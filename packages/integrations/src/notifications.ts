import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import {createECDH,createPrivateKey,sign} from 'node:crypto';

// External content is constant across kinds, amounts, sources and recipients.
export const notificationPreview = Object.freeze({title:'Business Management update',body:'Sign in to review your notifications.',url:'/notifications'});
export type NotificationOutcome='accepted'|'retryable'|'invalid_endpoint'|'unknown'|'unconfigured';
export interface NotificationEnvelope {
  readonly id:string;readonly channel:'push'|'email';readonly email:string|null;
  readonly subscription:{readonly endpoint:string;readonly keys:{readonly p256dh:string;readonly auth:string}}|null;
  /** Only the accountant's closed-month email carries its own text (owner, 19 Nov 2026). Every other notice uses notificationPreview. */
  readonly message?:{readonly subject:string;readonly text:string;readonly html:string};
}
export interface NotificationTransport {send(envelope:NotificationEnvelope):Promise<NotificationOutcome>}
export type NotificationFetch=(url:string,init:RequestInit)=>Promise<Response>;
export function createPushNotificationTransport(input:{publicKey:string;privateKey:string;subject:string;origins:readonly string[]},request:NotificationFetch=fetch):NotificationTransport {
  const publicBytes=Buffer.from(input.publicKey,'base64url'),privateBytes=Buffer.from(input.privateKey,'base64url');
  const ecdh=createECDH('prime256v1');ecdh.setPrivateKey(privateBytes);
  if(publicBytes.length!==65||publicBytes[0]!==4||privateBytes.length!==32||!ecdh.getPublicKey().equals(publicBytes)||!/^mailto:[^\s]+@[^\s]+$/u.test(input.subject))throw new Error('Push signing configuration is invalid.');
  const key=createPrivateKey({format:'jwk',key:{kty:'EC',crv:'P-256',x:publicBytes.subarray(1,33).toString('base64url'),y:publicBytes.subarray(33).toString('base64url'),d:privateBytes.toString('base64url')}});
  const origins=new Set(input.origins.map(value=>{const u=new URL(value);if(u.protocol!=='https:'||u.origin!==value||u.port||u.hostname==='localhost'||u.hostname.includes(':')||/^\d+\./u.test(u.hostname))throw new Error('Approved push origin is invalid.');return value;}));
  return {async send(envelope){
    if(envelope.channel!=='push'||!envelope.subscription)return 'unconfigured';
    const endpoint=new URL(envelope.subscription.endpoint);
    if(!origins.has(endpoint.origin)||endpoint.username||endpoint.password||endpoint.hash)return 'unconfigured';
    const header=Buffer.from(JSON.stringify({typ:'JWT',alg:'ES256'})).toString('base64url');
    const claims=Buffer.from(JSON.stringify({aud:endpoint.origin,exp:Math.floor(Date.now()/1000)+3600,sub:input.subject})).toString('base64url');
    const content=`${header}.${claims}`,signature=sign('sha256',Buffer.from(content),{key,dsaEncoding:'ieee-p1363'}).toString('base64url');
    try{
      // RFC 8030 payload-free wake-up; the SW displays only constant local text.
      // RFC 8292 VAPID signs the push-service audience, never business identifiers.
      const r=await request(endpoint.href,{method:'POST',redirect:'error',headers:{authorization:`vapid t=${content}.${signature}, k=${input.publicKey}`,TTL:'300','content-length':'0'},signal:AbortSignal.timeout(5000)});
      await r.body?.cancel();
      return r.status===201||r.status===202?'accepted':r.status===404||r.status===410?'invalid_endpoint':r.status===429?'retryable':r.status===401||r.status===403?'unconfigured':'unknown';
    }catch{return 'unknown';}
  }};
}
// Reuse the project's existing authentication email provider, separately opted in.
export function createEmailNotificationTransport(input:{from:string;apiKey:string},request:NotificationFetch=fetch):NotificationTransport {
  if(!input.from.trim()||!input.apiKey.trim())throw new Error('Notification email configuration is invalid.');
  return {async send(envelope){
    if(envelope.channel!=='email'||!envelope.email)return 'unconfigured';
    try{
      const r=await request('https://api.resend.com/emails',{method:'POST',redirect:'error',headers:{authorization:`Bearer ${input.apiKey}`,'content-type':'application/json','idempotency-key':envelope.id},
        body:JSON.stringify(envelope.message?{from:input.from,to:[envelope.email],subject:envelope.message.subject,text:envelope.message.text,html:envelope.message.html}:{from:input.from,to:[envelope.email],subject:notificationPreview.title,text:notificationPreview.body}),signal:AbortSignal.timeout(5000)});
      // Provider IDs/diagnostics never enter logs, inboxes or failure codes.
      await r.body?.cancel();
      return r.status>=200&&r.status<300?'accepted':r.status===429?'retryable':r.status===401||r.status===403?'unconfigured':'unknown';
    }catch{return 'unknown';}
  }};
}
// Provider adapters must classify a timeout after a possible send as unknown.
export function createNotificationTransport(adapters:{email?:NotificationTransport;push?:NotificationTransport}):NotificationTransport {
  return {async send(envelope){
    const adapter=adapters[envelope.channel];
    if(adapter===undefined)return 'unconfigured';
    try{return await adapter.send(envelope);}catch{return 'unknown';}
  }};
}
export function createCaptureNotificationTransport(input:{mode:string;directory:string}):NotificationTransport {
  if(!['development','test','ci'].includes(input.mode)||!isAbsolute(input.directory))throw new Error('Capture requires a local environment and absolute directory.');
  return {async send(envelope){
    if(envelope.channel==='email'&&!envelope.email?.endsWith('@example.invalid'))return 'unconfigured';
    if(envelope.channel==='push'&&new URL(envelope.subscription?.endpoint??'https://invalid.invalid').hostname!=='push.example.invalid')return 'unconfigured';
    // Never resolves or contacts a recipient/endpoint. Deterministic local receipt.
    if(!/^[a-f0-9-]{36}$/u.test(envelope.id))return 'unconfigured';
    await mkdir(input.directory,{recursive:true});
    await writeFile(join(input.directory,`${envelope.id}.json`),JSON.stringify({id:envelope.id,channel:envelope.channel,preview:notificationPreview,...(envelope.message?{message:envelope.message}:{}),acceptance:'synthetic_capture'}),'utf8');
    return 'accepted';
  }};
}

import {required} from '../support/required-value.js';
import {createHash,randomUUID,createECDH,createPublicKey,verify} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,readdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {expect,it} from 'vitest';
import {createCaptureNotificationTransport,createNotificationTransport,createPushNotificationTransport,createEmailNotificationTransport,notificationPreview} from '@bm/integrations';
import {encodeBoundedCursor,parseBoundedCursor} from '../../apps/web/lib/bounded-cursor.js';
it('external adapters default closed and treat exceptions as uncertain rather than retrying possible sends',async()=>{
 const envelope={id:randomUUID(),channel:'email' as const,email:'synthetic@example.invalid',subscription:null};
 expect(await createNotificationTransport({}).send(envelope)).toBe('unconfigured');
 expect(await createNotificationTransport({email:{async send(){throw Error('private provider response');}}}).send(envelope)).toBe('unknown');
});
it('capture never contacts real recipients; stored receipt has constant preview and no address, endpoint or source',async()=>{
 const directory=mkdtempSync(join(tmpdir(),'bm026-capture-'));
 try{
  expect(()=>createCaptureNotificationTransport({mode:'production',directory})).toThrow();
  const transport=createCaptureNotificationTransport({mode:'test',directory});
  const envelope={id:randomUUID(),channel:'email' as const,email:'synthetic@example.invalid',subscription:null};
  expect(await transport.send({...envelope,email:'person@real.invalid'})).toBe('unconfigured');
  expect(await transport.send(envelope)).toBe('accepted');expect(await transport.send(envelope)).toBe('accepted');
  expect(readdirSync(directory)).toHaveLength(1);
  const result=readFileSync(join(directory,`${envelope.id}.json`),'utf8');
  expect(JSON.parse(result).preview).toEqual(notificationPreview);expect(result).not.toMatch(/synthetic@|amount|reason|endpoint|advance|payroll/iu);
 }finally{rmSync(directory,{recursive:true,force:true});}
});
it('configured push uses verified VAPID audience/signature, an empty wake-up body, allowed origins, and bounded acceptance semantics',async()=>{
 const key=createECDH('prime256v1');key.generateKeys();const publicBytes=key.getPublicKey(),publicKey=publicBytes.toString('base64url');
 // getPrivateKey() drops leading zero bytes (about 1 run in 256): pad to the 32 bytes a P-256 key has.
 const config={publicKey,privateKey:Buffer.from(key.getPrivateKey().toString('hex').padStart(64,'0'),'hex').toString('base64url'),subject:'mailto:synthetic@example.invalid',origins:['https://push.example.invalid']};
 const calls:{url:string;init:RequestInit}[]=[],transport=createPushNotificationTransport(config,async(url,init)=>{calls.push({url,init});return new Response(null,{status:201});});
 const input={id:randomUUID(),channel:'push' as const,email:null,subscription:{endpoint:'https://push.example.invalid/synthetic',keys:{p256dh:'B'.repeat(87),auth:'a'.repeat(22)}}};
 expect(await transport.send(input)).toBe('accepted');expect(calls).toHaveLength(1);expect(calls[0]?.init.body).toBeUndefined();
 const headers=new Headers(calls[0]?.init.headers),authorization=required(headers.get('authorization'));
 const jwt=required(authorization.slice('vapid t='.length).split(', k=')[0]),parts=jwt.split('.');expect(parts).toHaveLength(3);
 const payload=JSON.parse(Buffer.from(required(parts[1]),'base64url').toString('utf8'));expect(payload.aud).toBe('https://push.example.invalid');expect(payload.exp-Math.floor(Date.now()/1000)).toBeLessThanOrEqual(3600);expect(payload.sub).toBe(config.subject);
 const publicObject=createPublicKey({format:'jwk',key:{kty:'EC',crv:'P-256',x:publicBytes.subarray(1,33).toString('base64url'),y:publicBytes.subarray(33).toString('base64url')}});
 expect(verify('sha256',Buffer.from(parts.slice(0,2).join('.')),{key:publicObject,dsaEncoding:'ieee-p1363'},Buffer.from(required(parts[2]),'base64url'))).toBe(true);
 expect(headers.get('TTL')).toBe('300');expect(authorization).not.toContain(input.id);
 expect(await transport.send({...input,subscription:{...input.subscription,endpoint:'https://foreign.invalid/secret'}})).toBe('unconfigured');expect(calls).toHaveLength(1);
 for(const [status,outcome] of [[410,'invalid_endpoint'],[429,'retryable'],[503,'unknown'],[401,'unconfigured']] as const)expect(await createPushNotificationTransport(config,async()=>new Response(null,{status})).send(input)).toBe(outcome);
 expect(await createPushNotificationTransport(config,async()=>{throw Error('timeout after possible send');}).send(input)).toBe('unknown');
});
it('email adapter reuses existing provider with constant content and idempotency, never emits private provider diagnostics',async()=>{
 const input={id:randomUUID(),channel:'email' as const,email:'synthetic@example.invalid',subscription:null},requests:RequestInit[]=[];
 const adapter=createEmailNotificationTransport({from:'synthetic@example.invalid',apiKey:'synthetic-nonfunctional'},async(url,init)=>{expect(url).toBe('https://api.resend.com/emails');requests.push(init);return new Response(null,{status:202});});
 expect(await adapter.send(input)).toBe('accepted');
 const body=JSON.parse(String(requests[0]?.body));expect(body).toEqual({from:'synthetic@example.invalid',to:[input.email],subject:notificationPreview.title,text:notificationPreview.body});
 expect(new Headers(requests[0]?.headers).get('idempotency-key')).toBe(input.id);
 expect(await createEmailNotificationTransport({from:'synthetic@example.invalid',apiKey:'synthetic'},async()=>{throw Error('private response');}).send(input)).toBe('unknown');
});
it('inbox continuations reject tampering and changed tenant, actor, session, limit or collection',()=>{
 const scope={actorUserId:randomUUID(),tenantId:randomUUID(),locationId:'personal',supportGrantId:null,collection:'notifications.v1',filter:JSON.stringify([randomUUID(),'20'])};
 const state={lastId:randomUUID(),snapshot:'12345'},secret='s'.repeat(40),token=encodeBoundedCursor(secret,scope,state);
 expect(parseBoundedCursor(token,secret,scope)).toEqual(state);
 for(const change of [{tenantId:randomUUID()},{actorUserId:randomUUID()},{filter:'another-session'},{filter:'another-limit'},{collection:'other'}])expect(parseBoundedCursor(token,secret,{...scope,...change})).toBeNull();
 expect(parseBoundedCursor(token.slice(0,-10)+'forged',secret,scope)).toBeNull();
});
it('preserves protected migration 001–079 byte-for-byte against required BM-026 base',()=>{
 const names=readdirSync('packages/database/migrations').filter(n=>/^\d{3}_/u.test(n)&&n<'080').sort();expect(names).toHaveLength(79);
 const blobs=execFileSync('git',['cat-file','--batch'],{input:names.map(n=>`560e1aaeb5d4fb5fd643c22ae186fbd5126a4907:packages/database/migrations/${n}`).join('\n')+'\n',maxBuffer:20000000});
 let offset=0;for(const name of names){const end=blobs.indexOf(10,offset),header=blobs.subarray(offset,end).toString('utf8'),size=Number(header.split(' ').at(-1));expect(Number.isSafeInteger(size)).toBe(true);expect(readFileSync(`packages/database/migrations/${name}`).equals(blobs.subarray(end+1,end+1+size))).toBe(true);offset=end+size+2;}
});

it('BM-026 R1 preserves all 001–082 bytes and the historical restore approval boundary',()=>{
 const names=readdirSync('packages/database/migrations').filter(n=>/^\d{3}_/u.test(n)&&n<'083').sort();expect(names).toHaveLength(82);
 const paths=[...names.map(n=>'packages/database/migrations/'+n),'infra/staging/ops/restore-verify.sh'];
 const blobs=execFileSync('git',['cat-file','--batch'],{input:paths.map(n=>'744247f9eb35c762bc3522fb0a11e03e03364db8:'+n).join('\n')+'\n',maxBuffer:20000000});
 let offset=0;for(const path of paths){const end=blobs.indexOf(10,offset),size=Number(blobs.subarray(offset,end).toString('utf8').split(' ').at(-1));expect(Number.isSafeInteger(size)).toBe(true);
  const historical=blobs.subarray(end+1,end+1+size),current=readFileSync(path);
  if(path==='infra/staging/ops/restore-verify.sh'){
   // OP-03 explicitly adds optimizer preparation to the disposable restored DB.
   // Every other byte of the approved historical restoration remains frozen.
   const anchor='pg_restore --exit-on-error --no-owner --no-privileges --dbname="$restore_db" "$dump_file"\n';
   const addition='# PostgreSQL dumps omit optimizer statistics. Recovery includes preparing them,\n# before any working-service or timing claim; never ANALYZE the live database.\nPGDATABASE="$restore_db" psql --no-password --set=ON_ERROR_STOP=1 --command=\'ANALYZE\' >/dev/null\n';
   const old=historical.toString('utf8');expect(old.split(anchor)).toHaveLength(2);expect(current.toString('utf8').split(addition)).toHaveLength(2);
   expect(current.equals(Buffer.from(old.replace(anchor,anchor+addition)))).toBe(true);
  }else expect(current.equals(historical)).toBe(true);
  offset=end+size+2;}
});

it('preserves the already-applied R1 capacity migration 083 during the approved detail prerequisite',()=>{
 expect(createHash('sha256').update(readFileSync('packages/database/migrations/083_bm026_push_binding_capacity.sql')).digest('hex')).toBe('38fa379c575f9f7404d6954fd9d40823ee0e75680883f51d0c60a469a2f2adb6');
});

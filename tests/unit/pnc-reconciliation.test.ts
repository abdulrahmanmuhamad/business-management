import { randomUUID } from 'node:crypto';
import { expect,it } from 'vitest';
import { parseReconcileRequest } from '../../apps/web/lib/pnc-api.js';
import { encodePncCursor,parsePncCursor,type PncCursorScope } from '../../apps/web/lib/pnc-cursor.js';
it('bounds reconcile scope and rejects forged authority, tolerance, amount and incompatible machine shapes',()=>{
 const command={scope:'ONE_MACHINE',machine_id:randomUUID(),reports:[{report_id:randomUUID(),expected_report_version:1}],expected_window_config_version_id:randomUUID()};
 expect(parseReconcileRequest(command)).toEqual(command);
 for(const extra of [{tenant_id:randomUUID()},{actor_id:randomUUID()},{tolerance:{minor_units:'1'}},{recorded_total:{minor_units:'0'}}])expect(parseReconcileRequest({...command,...extra})).toBe(null);
 for(const reports of [[],[...command.reports,...command.reports],[{...command.reports[0],expected_report_version:0}],[{...command.reports[0],expected_report_version:1.5}]])expect(parseReconcileRequest({...command,reports})).toBe(null);
 expect(parseReconcileRequest({...command,machine_id:null})).toBe(null);expect(parseReconcileRequest({...command,scope:'ALL_APPLICABLE',machine_id:null})).not.toBe(null);
});
it('protects window and run-history cursors against cross-window/session/tenant/limit changes, tampering and expiry',()=>{
 const secret='bm019-synthetic-cursor-secret-'+ 'x'.repeat(32),now=Date.now();
 for(const kind of ['windows','comparison_history'] as const){
  const scope:PncCursorScope={actorUserId:randomUUID(),sessionId:randomUUID(),tenantId:randomUUID(),locationId:randomUUID(),supportGrantId:null,kind,recordId:kind==='windows'?null:randomUUID(),limit:3};
  const state={afterId:kind==='windows'?randomUUID():null,afterVersion:kind==='windows'?null:3,asOf:new Date(now).toISOString(),authority:'a'.repeat(64)};
  const token=encodePncCursor(secret,scope,state);expect(parsePncCursor(token,secret,scope,now)).toEqual(state);
  for(const changed of [{tenantId:randomUUID()},{sessionId:randomUUID()},{locationId:randomUUID()},{limit:4},...(kind==='comparison_history'?[{recordId:randomUUID()}]:[])])expect(parsePncCursor(token,secret,{...scope,...changed},now)).toBe(null);
  expect(parsePncCursor(token.slice(0,-2)+'xx',secret,scope,now)).toBe(null);expect(parsePncCursor(token,secret,scope,now+15*60000)).toBe(null);
 }
});

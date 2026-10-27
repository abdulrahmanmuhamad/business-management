import {expect,it} from 'vitest';
import {encodeReportCursor,parseReportCursor} from '../../apps/web/lib/report-cursor';
it('conceals page offsets, binds the full scope and preserves the original exclusive expiry',()=>{
 const secret='s'.repeat(40),scope='synthetic-actor-tenant-grant-session-report-rows-limit',now=1000000,state={afterOrdinal:'9223372036854775807',expiresAt:now+900000};
 const token=encodeReportCursor(secret,scope,state,now);expect(token).not.toContain(scope);expect(parseReportCursor(token,secret,scope,now)).toEqual(state);
 expect(parseReportCursor(token+'x',secret,scope,now)).toBeNull();expect(parseReportCursor(token,secret,scope+'other',now)).toBeNull();expect(parseReportCursor(token,secret,scope,state.expiresAt)).toBeNull();
 const next=encodeReportCursor(secret,scope,{...state,afterOrdinal:'100'},now+800000);expect(parseReportCursor(next,secret,scope,now+800000)?.expiresAt).toBe(state.expiresAt);
});

import{describe,it,expect,vi,afterEach}from'vitest';
import type{DatabasePool}from'@bm/database';
const {claim,settle}=vi.hoisted(()=>({claim:vi.fn(),settle:vi.fn()}));
vi.mock('@bm/database',()=>({claimPncFoundationJob:claim,settlePncFoundationJob:settle}));
import{processOnePncIngestionWork}from'../../apps/worker/src/pnc-ingestion.js';
const pool={} as DatabasePool;
afterEach(()=>{vi.useRealTimers();vi.resetAllMocks();});
describe('BM-018 bounded synthetic extraction dispatch',()=>{
 it('does not invoke an adapter for an idle or quarantined claim',async()=>{
 const dispatch=vi.fn();claim.mockResolvedValue({status:'idle'});expect(await processOnePncIngestionWork(pool,{kind:'synthetic',dispatch})).toEqual({status:'idle'});expect(dispatch).not.toHaveBeenCalled();expect(settle).not.toHaveBeenCalled();
 });
 it('constrains untrusted adapter outcomes to supported settlement modes',async()=>{
 claim.mockResolvedValue({status:'claimed',job_id:'opaque'});settle.mockResolvedValue({status:'quarantined'});
 await processOnePncIngestionWork(pool,{kind:'synthetic',dispatch:vi.fn().mockResolvedValue('post_report_as_owner')});expect(settle).toHaveBeenCalledWith(pool,{status:'claimed',job_id:'opaque'},'adapter_unavailable');
 });
 it('aborts and settles hung extraction as transient without an authoritative result',async()=>{
 vi.useFakeTimers();claim.mockResolvedValue({status:'claimed',job_id:'opaque'});settle.mockResolvedValue({status:'retryable'});let signal:AbortSignal|undefined;
 const result=processOnePncIngestionWork(pool,{kind:'synthetic',dispatch:async value=>{signal=value;return new Promise(()=>{});}});
 await vi.advanceTimersByTimeAsync(5000);expect(await result).toEqual({status:'retryable'});expect(signal?.aborted).toBe(true);expect(settle).toHaveBeenCalledWith(pool,{status:'claimed',job_id:'opaque'},'transient_failure');
 });
});

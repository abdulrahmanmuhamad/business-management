import { expect,it } from 'vitest';
import { parseLocationSettings } from '../../apps/web/lib/dashboard-settings';
it('settings reject unknown, invalid, blank and numeric-money fields before a command',()=>{
 for(const p of [null,[],{}, {expected_version:1},{expected_version:0,name:'x'}, {expected_version:1,name:' '},
  {expected_version:1,name:'x',author_id:'forged'}, {expected_version:1,currency:1}, {expected_version:1,pnc_cutoff:'25:00'},
  {expected_version:1,timezone:'invalid/zone'}, {expected_version:1,legal_entity_id:'forged'}])expect(parseLocationSettings(p)).toBeNull();
 expect(parseLocationSettings({expected_version:1,name:'Station'})).toEqual({expected_version:1,name:'Station'});
 expect(parseLocationSettings({expected_version:1,timezone:'America/New_York',currency:'USD',pnc_cutoff:'22:00'})).not.toBeNull();
});

import {createRequire} from 'node:module';
import {readFileSync} from 'node:fs';
import {expect,it} from 'vitest';
const require=createRequire(new URL('../../packages/contracts/package.json',import.meta.url)),Ajv=require('ajv/dist/2020.js').default,formats=require('ajv-formats').default;
const ajv=new Ajv({strict:false});formats(ajv);ajv.addSchema(JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8')),'bm');
const money=ajv.compile({$ref:'bm#/$defs/ReportAggregateMoney'}),request=ajv.compile({$ref:'bm#/$defs/ReportRequest'});
it('preserves exact aggregate extremes and rejects noncanonical monetary encodings',()=>{
 for(const minor_units of ['0','18446744073709551614','-18446744073709551614','9'.repeat(131072)])expect(money({currency:'USD',minor_units})).toBe(true);
 for(const minor_units of [1,'1e3','1.0','01','-0','+1','1'+'0'.repeat(131072)])expect(money({currency:'USD',minor_units})).toBe(false);
});
it('closes request and nested money objects, bounds locations and defers renderers',()=>{
 const command={location_ids:['00000000-0000-4000-8000-000000000001'],period:'daily',from_date:'2026-10-26',through_date:'2026-10-26',format:'json'};
 expect(request(command)).toBe(true);expect(request({...command,unexpected:'private'})).toBe(false);expect(request({...command,format:'xlsx'})).toBe(false);
 expect(request({...command,location_ids:Array(8).fill(command.location_ids[0])})).toBe(false);expect(money({currency:'USD',minor_units:'1',notes:'private'})).toBe(false);
 expect(readFileSync('packages/contracts/src/generated/schemas.json')).toEqual(readFileSync('docs/m0/contracts/schemas.json'));
});

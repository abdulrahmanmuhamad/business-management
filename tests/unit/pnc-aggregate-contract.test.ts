import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { expect, it } from 'vitest';
import Ajv2020 from '../../packages/contracts/node_modules/ajv/dist/2020.js';
import addFormats from '../../packages/contracts/node_modules/ajv-formats/dist/index.js';

const schema=JSON.parse(readFileSync('docs/m0/contracts/schemas.json','utf8'));
const ajv=new Ajv2020({strict:false});addFormats(ajv);ajv.addSchema(schema,'bm');
const total=ajv.compile({$ref:'bm#/$defs/PncNonnegativeAggregateMoney'});
const signed=ajv.compile({$ref:'bm#/$defs/PncSignedAggregateMoney'});
const money=(minor_units:unknown)=>({currency:'USD',minor_units});
it('R1 separates exact aggregate ranges, signs and strict money objects from unchanged individual schemas',()=>{
 const previous=JSON.parse(execFileSync('git',['show','ef108971225fed1ded08397f7bc943d045900725:docs/m0/contracts/schemas.json'],{encoding:'utf8'}));
 for(const name of ['Money','PositiveMoney','NonnegativeMoney'])expect(schema.$defs[name]).toEqual(previous.$defs[name]);
 for(const value of ['0','1','9223372036854775807','18446744073709551614','27670116110564327421']){
  expect(total(money(value))).toBe(true);expect(signed(money(value))).toBe(true);
 }
 for(const value of ['-1','-18446744073709551614']){expect(total(money(value))).toBe(false);expect(signed(money(value))).toBe(true);}
 for(const value of ['-0','01','+1','1.0','1e20',' 1','NaN','Infinity',1,null]){
  expect(total(money(value))).toBe(false);expect(signed(money(value))).toBe(false);
 }
 for(const validate of [total,signed]){
  expect(validate({...money('1'),private_field:'forbidden'})).toBe(false);
  expect(validate({...money('1'),currency:'usd'})).toBe(false);
  expect(validate({minor_units:'1'})).toBe(false);
 }
});
it('R1 matches the full PostgreSQL numeric integer boundary in canonical and generated schemas',()=>{
 expect(readFileSync('packages/contracts/src/generated/schemas.json')).toEqual(readFileSync('docs/m0/contracts/schemas.json'));
 const max='9'.repeat(131072),overflow='1'+'0'.repeat(131072);
 expect(total(money(max))).toBe(true);expect(signed(money(max))).toBe(true);expect(signed(money('-'+max))).toBe(true);
 for(const value of [overflow,'-'+overflow]){expect(total(money(value))).toBe(false);expect(signed(money(value))).toBe(false);}
});

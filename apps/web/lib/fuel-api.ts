import { canonicalFuelQuantity } from "@bm/domain";
import type { FuelAction } from "@bm/database";
import { strictObjectBody, uuidString } from "./api-security";

const date=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}$/u.test(v)&&
  !Number.isNaN(Date.parse(`${v}T00:00:00Z`))&&new Date(`${v}T00:00:00Z`).toISOString().slice(0,10)===v;
const version=(v:unknown):v is number=>Number.isSafeInteger(v)&&Number(v)>=1;
const instant=(v:unknown):v is string=>typeof v==="string"&&/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/u.test(v)&&!Number.isNaN(Date.parse(v));
export const fuelDate=date;

export function parseFuelCommand(value:unknown,action:FuelAction):Readonly<Record<string,unknown>>|null {
  const fields={create:["business_date","grade_id","tank_id","shift_assignment_id","kind","gallons","occurred_at","notes","expected_worksheet_version"],
    correct:["expected_version","gallons","occurred_at","notes","reason"],cancel:["expected_version","reason"],
    confirm:["business_date","grade_id","tank_id","shift_assignment_id","expected_version","mode","confirmed_delivery_ids"]};
  const body=strictObjectBody(value,fields[action]);if(body===null)return null;
  if(action==="create"||action==="confirm"){
    if(!date(body.business_date)||uuidString(body.grade_id)===null||uuidString(body.tank_id)===null||
      !(body.shift_assignment_id===null||uuidString(body.shift_assignment_id)!==null))return null;
  }
  if(action==="create"){
    if(!["opening","delivery","sold","closing"].includes(String(body.kind))||!Number.isSafeInteger(body.expected_worksheet_version)||Number(body.expected_worksheet_version)<0)return null;
  } else if(!version(body.expected_version))return null;
  if(action==="create"||action==="correct"){
    if(typeof body.gallons!=="string"||!instant(body.occurred_at))return null;
    try{body.gallons=canonicalFuelQuantity(body.gallons);}catch{return null;}
    if(body.notes!==undefined&&(typeof body.notes!=="string"||body.notes.length>4000))return null;
  }
  if(action==="correct"||action==="cancel"){
    if(typeof body.reason!=="string"||body.reason.trim().length<1||body.reason.length>4000)return null;
  }
  if(action==="confirm"){
    const ids=body.confirmed_delivery_ids;
    if(!Array.isArray(ids)||ids.length>1000||ids.some(id=>uuidString(id)===null)||new Set(ids).size!==ids.length||
      body.mode!==(ids.length===0?"no_deliveries":"complete_list"))return null;
    body.confirmed_delivery_ids=[...ids].sort();
  }
  return body;
}

export function parseFuelConfiguration(value:unknown){
  const body=strictObjectBody(value,["record_id","grade_id","label","active","expected_version"]);
  if(body===null||typeof body.label!=="string"||body.label.trim().length<1||body.label.trim().length>100||typeof body.active!=="boolean"||
    !Number.isSafeInteger(body.expected_version)||Number(body.expected_version)<0||
    (body.record_id!==undefined&&uuidString(body.record_id)===null)||(body.grade_id!==undefined&&uuidString(body.grade_id)===null)||
    (body.record_id===undefined)!==(body.expected_version===0))return null;
  return {label:body.label.trim(),active:body.active,expectedVersion:Number(body.expected_version),
    ...(body.record_id===undefined?{}:{recordId:String(body.record_id)}),...(body.grade_id===undefined?{}:{gradeId:String(body.grade_id)})};
}

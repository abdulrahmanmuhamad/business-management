import type { LocationSettingsCommand } from "@bm/database";
export function parseLocationSettings(value:unknown):LocationSettingsCommand|null {
  if(value===null||typeof value!=="object"||Array.isArray(value))return null;
  const p=value as Record<string,unknown>,keys=Object.keys(p);
  if(keys.length<2||keys.some(k=>!["expected_version","name","timezone","currency","currency_precision","business_day_cutoff","pnc_cutoff","legal_entity_id"].includes(k))||
    !Number.isSafeInteger(p.expected_version)||Number(p.expected_version)<1||Number(p.expected_version)>999999999)return null;
  for(const key of keys.filter(k=>k!=="expected_version")) {
    const v=p[key];
    if(key==='currency_precision'){if(!Number.isInteger(v)||Number(v)<0||Number(v)>9)return null;continue;}
    if(typeof v!=="string"||v.length===0||v.length>200)return null;
    if(key==="name"&&v.trim().length===0)return null;
    if(key==="timezone"){try{new Intl.DateTimeFormat("en",{timeZone:v});}catch{return null;}}
    if(key==="currency"&&!/^[A-Z]{3}$/u.test(v))return null;
    if(["business_day_cutoff","pnc_cutoff"].includes(key)&&!/^(?:[01][0-9]|2[0-3]):[0-5][0-9]$/u.test(v))return null;
    if(key==="legal_entity_id"&&!/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/iu.test(v))return null;
  }
  return p as unknown as LocationSettingsCommand;
}

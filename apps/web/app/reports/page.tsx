import {authorize} from '@bm/domain';
import {BusinessShell,RequireLocation,type BusinessShellState} from '../business-shell';
import {ReportsClient} from './reports-client';
import {readAuthorizedLocationAbout} from '@bm/database';
import {policyPool} from '../../lib/server-context';
import {canManageAccountants} from '../../lib/accountant-http';
import {MonthsClient} from './months-client';
import './months.css';
type Parameters={readonly location?:string|readonly string[];readonly view?:string;readonly period?:string;readonly from?:string;readonly through?:string;readonly revision?:string};
export default async function ReportsPage({searchParams}:{readonly searchParams:Promise<Parameters>}){
 const parameters=await searchParams;
 return <BusinessShell active="reports" searchParams={searchParams}>{({selection,current})=>{
  // Reports → Months (owner, 19 Nov 2026): every station's months, for the owner only.
  const owner=canManageAccountants(current.policy),months=owner&&parameters.view==='months';
  const loc=typeof parameters.location==='string'?`location=${encodeURIComponent(parameters.location)}&`:'';
  const tabs=owner?<nav className="reports-tabs" aria-label="Reports"><a href={`/reports${loc?'?'+loc.slice(0,-1):''}`} aria-current={months?undefined:'page'}>Period reports</a><a href={`/reports?${loc}view=months`} aria-current={months?'page':undefined}>Months</a></nav>:null;
  if(months)return <>{tabs}<MonthsClient/></>;
  if(selection.kind!=='location')return <>{tabs}<RequireLocation selection={selection}/></>;
  const locationId=selection.location.locationId;
  const canView=current.policy.membership?.role!=='employee'&&['financial_reports','operations'].every(feature=>authorize(current.policy,{locationId,feature:feature as 'financial_reports'|'operations',action:'view',fields:[feature==='financial_reports'?'reports.*':'operations.*']}).allowed);
  if(!canView)return <section className="module-hero"><h1>Reports unavailable</h1><p>Your current access does not include operational reports for this location.</p></section>;
  const period=['daily','weekly','monthly','yearly','custom'].includes(parameters.period??'')?parameters.period??'daily':'daily';
  const date=/^\d{4}-\d{2}-\d{2}$/u,from=date.test(parameters.from??'')?parameters.from??'':'',through=date.test(parameters.through??'')?parameters.through??'':'';
  const revision=/^[0-9a-f-]{36}$/u.test(parameters.revision??'')?parameters.revision??'':'';
  const canExport=authorize(current.policy,{locationId,feature:'financial_reports',action:'export',fields:['reports.*']}).allowed;
  return <>{tabs}<Reports current={current} locationId={locationId} locationName={selection.location.name} period={period} from={from} through={through} revision={revision} canExport={canExport}/></>;
 }}</BusinessShell>;
}

/** Operational reports, plus POS sales and tills for a chosen period (owner, 18 Nov 2026), which need the store's business date. */
async function Reports({current,locationId,locationName,period,from,through,revision,canExport}:{readonly current:BusinessShellState['current'];readonly locationId:string;readonly locationName:string;readonly period:string;readonly from:string;readonly through:string;readonly revision:string;readonly canExport:boolean}){
 const about=await readAuthorizedLocationAbout(policyPool(),{tenantId:current.policy.tenantId as string,actorUserId:current.session.user.id,locationId,
  ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId})}).catch(()=>null);
 return <ReportsClient key={`${locationId}:${period}:${from}:${through}:${revision}`} locationId={locationId} locationName={locationName} period={period} from={from} through={through} revisionId={revision} canExport={canExport}
  today={about?.current_business_date??new Date().toISOString().slice(0,10)}/>;
}

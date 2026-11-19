import {authorize} from '@bm/domain';
import {BusinessShell,RequireLocation,type BusinessShellState} from '../business-shell';
import {ReportsClient} from './reports-client';
import {readAuthorizedLocationAbout} from '@bm/database';
import {policyPool} from '../../lib/server-context';
type Parameters={readonly location?:string|readonly string[];readonly period?:string;readonly from?:string;readonly through?:string;readonly revision?:string};
export default async function ReportsPage({searchParams}:{readonly searchParams:Promise<Parameters>}){
 const parameters=await searchParams;
 return <BusinessShell active="reports" searchParams={searchParams}>{({selection,current})=>{
  if(selection.kind!=='location')return <RequireLocation selection={selection}/>;
  const locationId=selection.location.locationId;
  const canView=current.policy.membership?.role!=='employee'&&['financial_reports','operations'].every(feature=>authorize(current.policy,{locationId,feature:feature as 'financial_reports'|'operations',action:'view',fields:[feature==='financial_reports'?'reports.*':'operations.*']}).allowed);
  if(!canView)return <section className="module-hero"><h1>Reports unavailable</h1><p>Your current access does not include operational reports for this location.</p></section>;
  const period=['daily','weekly','monthly','yearly','custom'].includes(parameters.period??'')?parameters.period??'daily':'daily';
  const date=/^\d{4}-\d{2}-\d{2}$/u,from=date.test(parameters.from??'')?parameters.from??'':'',through=date.test(parameters.through??'')?parameters.through??'':'';
  const revision=/^[0-9a-f-]{36}$/u.test(parameters.revision??'')?parameters.revision??'':'';
  const canExport=authorize(current.policy,{locationId,feature:'financial_reports',action:'export',fields:['reports.*']}).allowed;
  return <Reports current={current} locationId={locationId} locationName={selection.location.name} period={period} from={from} through={through} revision={revision} canExport={canExport}/>;
 }}</BusinessShell>;
}

/** Operational reports, plus POS sales and tills for a chosen period (owner, 18 Nov 2026), which need the store's business date. */
async function Reports({current,locationId,locationName,period,from,through,revision,canExport}:{readonly current:BusinessShellState['current'];readonly locationId:string;readonly locationName:string;readonly period:string;readonly from:string;readonly through:string;readonly revision:string;readonly canExport:boolean}){
 const about=await readAuthorizedLocationAbout(policyPool(),{tenantId:current.policy.tenantId as string,actorUserId:current.session.user.id,locationId,
  ...(current.policy.supportGrantId===undefined?{}:{supportGrantId:current.policy.supportGrantId})}).catch(()=>null);
 return <ReportsClient key={`${locationId}:${period}:${from}:${through}:${revision}`} locationId={locationId} locationName={locationName} period={period} from={from} through={through} revisionId={revision} canExport={canExport}
  today={about?.current_business_date??new Date().toISOString().slice(0,10)}/>;
}

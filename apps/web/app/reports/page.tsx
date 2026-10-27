import {authorize} from '@bm/domain';
import {BusinessShell,RequireLocation} from '../business-shell';
import {ReportsClient} from './reports-client';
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
  return <ReportsClient key={`${locationId}:${period}:${from}:${through}:${revision}`} locationId={locationId} locationName={selection.location.name} period={period} from={from} through={through} revisionId={revision} canExport={authorize(current.policy,{locationId,feature:'financial_reports',action:'export',fields:['reports.*']}).allowed}/>;
 }}</BusinessShell>;
}

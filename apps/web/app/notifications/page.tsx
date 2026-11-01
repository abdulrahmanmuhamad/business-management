import {BusinessShell} from '../business-shell';
import {NotificationsClient} from './notifications-client';
export default async function NotificationsPage({searchParams}:{readonly searchParams:Promise<{readonly location?:string|readonly string[]}>}){
  return <BusinessShell active="notifications" searchParams={searchParams}>{({current,supportActive,role})=>supportActive?
    <section className="module-hero"><h1>Personal notifications unavailable</h1><p>Support grants provide scoped access through the business modules. They do not subscribe administrators to business notifications.</p></section>:
    <NotificationsClient managerPersonalWorkspace={role==='manager'} key={`${current.session.user.id}:${current.policy.tenantId}:${current.session.session.id}`} notificationContext={`${current.session.user.id}:${current.policy.tenantId}:${current.session.session.id}`} pushPublicKey={process.env.NOTIFICATION_PUSH_PUBLIC_KEY??''}/>}</BusinessShell>;
}

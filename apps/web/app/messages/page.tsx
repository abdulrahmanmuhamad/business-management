import { BusinessShell } from '../business-shell';
import { msgUnread } from '@bm/database';
import { policyPool } from '../../lib/server-context';
import { MessagesApp } from './messages-app';
import { StoreList, type Store } from './stores';

/** Messages (owner, 25 Dec 2026): announcements, the team chat and private chats, one location at a time. */
export default async function Messages({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly view?: string | readonly string[] }> }) {
  const { view } = await searchParams;
  return <BusinessShell active="messages" searchParams={searchParams}>{state => {
    if (state.supportActive) return <section className="module-hero"><h1>Messages</h1><p>Support can&rsquo;t open the messages of a business.</p></section>;
    const [first] = state.locations, sessionId = state.current.session.session.id, stores = state.locations.map(location => ({ id: location.locationId, name: location.name }));
    if (first === undefined) return <section className="module-hero"><h1>Messages</h1><p>You are not at any store yet.</p></section>;
    // A link to one chat or announcement opens it whichever store is chosen: the server decides who may read it.
    const chosen = state.selection.kind === 'location' ? state.selection.location : state.locations.length === 1 || view === 'private' || view === 'post' || view === 'keys' ? first : null;
    if (chosen !== null) return <Opened key={chosen.locationId} sessionId={sessionId} stores={stores} locationId={chosen.locationId} />;
    return <Opened sessionId={sessionId} stores={stores} locationId={null} />;
  }}</BusinessShell>;
}

/** The page starts with the unread counts of each store, so the labels do not appear late. Without them it still opens. */
async function Opened({ sessionId, stores, locationId }: { readonly sessionId: string; readonly stores: readonly Store[]; readonly locationId: string | null }) {
  const unread = stores.length > 1 ? await msgUnread(policyPool(), { sessionId }).catch(() => null) : null;
  return locationId === null ? <StoreList stores={stores} initial={unread} /> : <MessagesApp locationId={locationId} stores={stores} unread={unread} />;
}

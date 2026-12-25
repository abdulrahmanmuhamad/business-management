import { BusinessShell } from '../business-shell';
import { moduleHref } from '../../lib/ui-shell';
import { MessagesApp } from './messages-app';

/** Messages (owner, 25 Dec 2026): announcements, the team chat and private chats, one location at a time. */
export default async function Messages({ searchParams }: { readonly searchParams: Promise<{ readonly location?: string | readonly string[]; readonly view?: string | readonly string[] }> }) {
  const { view } = await searchParams;
  return <BusinessShell active="messages" searchParams={searchParams}>{state => {
    if (state.supportActive) return <section className="module-hero"><h1>Messages</h1><p>Support can&rsquo;t open the messages of a business.</p></section>;
    const [first] = state.locations;
    if (first === undefined) return <section className="module-hero"><h1>Messages</h1><p>You are not at any store yet.</p></section>;
    // A link to one chat or announcement opens it whichever store is chosen: the server decides who may read it.
    const chosen = state.selection.kind === 'location' ? state.selection.location : state.locations.length === 1 || view === 'private' || view === 'post' || view === 'keys' ? first : null;
    if (chosen !== null) return <MessagesApp key={chosen.locationId} locationId={chosen.locationId} />;
    return <section className="module-hero" aria-labelledby="messages-store"><h1 id="messages-store">Messages</h1><p>Each store has its own messages. Choose a store.</p>
      <ul className="choose-location-list" aria-label="Stores">{state.locations.map(location => <li key={location.locationId}><a className="module-button module-button--secondary" href={moduleHref('/messages', location.locationId)}>{location.name}</a></li>)}</ul></section>;
  }}</BusinessShell>;
}

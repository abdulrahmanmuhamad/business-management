'use client';
import type { MsgUnread } from '@bm/database';
import { messagesHref } from './model';
import { useUnreadPlaces } from './unread';
import './messages.css';

/** Which store the new messages are at (owner, 31 Dec 2026): the number in the menu adds up all of them. */
export interface Store { readonly id: string; readonly name: string }
const New = ({ count }: { readonly count: number }) => <span className="msg-new-count">{count >= 100 ? '99+' : count} new</span>;
const countAt = (unread: MsgUnread | null, id: string) => unread?.stores.find(store => store.location_id === id)?.unread ?? 0;

/** Choosing a store: the ones with something new come first, each with its number. */
export function StoreList({ stores, initial }: { readonly stores: readonly Store[]; readonly initial: MsgUnread | null }) {
  const unread = useUnreadPlaces(initial), rows = stores.map(store => ({ ...store, count: countAt(unread, store.id) }));
  const ordered = [...rows.filter(store => store.count > 0), ...rows.filter(store => store.count === 0)], privately = unread?.private ?? 0, [first] = ordered;
  return <section className="msg msg-stores" aria-labelledby="messages-store"><header className="msg-head"><div><h1 id="messages-store">Messages</h1><p>Each store has its own messages. Choose a store.</p></div></header>
    {privately > 0 && first !== undefined && <a className="msg-card msg-row msg-store msg-store--new" href={messagesHref(first.id)}><span className="msg-row__text"><strong>Private chats</strong><span>You see the same private chats at every store</span></span><New count={privately} /></a>}
    <ul className="msg-card msg-list-card" aria-label="Stores">{ordered.map(store => <li key={store.id}><a className={`msg-row msg-store${store.count > 0 ? ' msg-store--new' : ''}`} href={messagesHref(store.id)}>
      <span className="msg-row__text"><strong>{store.name}</strong></span>{store.count > 0 ? <New count={store.count} /> : <span className="msg-note" aria-hidden="true">→</span>}</a></li>)}</ul></section>;
}

/** Inside one store: the other stores that have something new. */
export function OtherStores({ here, stores, initial }: { readonly here: string; readonly stores: readonly Store[]; readonly initial: MsgUnread | null }) {
  const unread = useUnreadPlaces(initial), others = stores.map(store => ({ ...store, count: countAt(unread, store.id) })).filter(store => store.id !== here && store.count > 0);
  if (others.length === 0) return null;
  return <nav className="msg-others" aria-label="New at other stores"><span>New at other stores</span>{others.map(store => <a key={store.id} href={messagesHref(store.id)}>{store.name}<New count={store.count} /></a>)}</nav>;
}

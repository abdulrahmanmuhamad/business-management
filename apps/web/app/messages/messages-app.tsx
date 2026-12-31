'use client';
import { useCallback, useEffect, useMemo, useState, useSyncExternalStore, type MouseEvent } from 'react';
import { useSearchParams } from 'next/navigation';
import { useAuthorizedRead } from '../use-authorized-read';
import { useAccountKey, type AccountKey } from './account-key';
import { Home, type HomeData } from './home';
import type { MsgUnread } from '@bm/database';
import type { DeviceKey } from '../../lib/message-keys';
import { KeySettings, KeySetup, KeyUnlock, StartedAgain } from './key-setup';
import { API } from './messages-api';
import { messagesHref, placeFrom, type Place } from './model';
import { NewPost, PostView } from './posts';
import { PrivateRoom } from './private';
import { OtherStores, type Store } from './stores';
import { useRoomFrame } from './room-frame';
import { onRead } from './seen';
import { TeamRoom } from './team';
import { messagesChanged } from './unread';
import './messages.css';

const WIDE = '(min-width: 64.0625rem)';
function useWide(): boolean {
  return useSyncExternalStore(listener => { const query = window.matchMedia(WIDE); query.addEventListener('change', listener); return () => query.removeEventListener('change', listener); }, () => window.matchMedia(WIDE).matches, () => false);
}

/**
 * Messages (owner, 25 Dec 2026): announcements, the team chat and private chats of one location. Moving between them
 * does not load a new page, so a key kept only in this tab (a shared phone) stays open and unsent words stay in their box.
 */
export function MessagesApp({ locationId, stores, unread }: { readonly locationId: string; readonly stores: readonly Store[]; readonly unread: MsgUnread | null }) {
  const query = useSearchParams(), place = useMemo(() => placeFrom(query), [query]), wide = useWide();
  const { data: home, error, denied, refresh } = useAuthorizedRead<HomeData>(`${API}/home?location=${locationId}`);
  const { account, reload } = useAccountKey(home?.me.user_id ?? null, home === null ? undefined : home.key.key_id);
  const go = useCallback((next: Place) => { window.history.pushState(null, '', messagesHref(locationId, next.view, next.id)); window.scrollTo(0, 0); }, [locationId]);
  const changed = useCallback(() => { void refresh(); messagesChanged(); }, [refresh]);
  useEffect(() => onRead(() => void refresh()), [refresh]);
  useRoomFrame(home !== null && !wide && (place.view === 'team' || place.view === 'private'));
  // Links of this page change what it shows; anything else in the app still loads its own page.
  function follow(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    const anchor = event.target instanceof Element ? event.target.closest('a[href^="/messages?"]') : null;
    if (!(anchor instanceof HTMLAnchorElement)) return;
    // Another store's messages are another page.
    const to = new URL(anchor.href).searchParams;
    if (to.get('location') !== locationId) return;
    event.preventDefault();
    go(placeFrom(to));
  }
  const room = place.view === 'team' || place.view === 'private';
  if (home === null) return <div className="msg"><h1>Messages</h1>{error === '' ? <p role="status" className="msg-note">Loading messages…</p>
    : <p role="alert" className="module-message module-message--error">{denied ? 'Messages are not available to you at this store.' : 'Messages could not be loaded. Check your connection.'} <button type="button" className="msg-link" onClick={() => void refresh()}>Try again</button></p>}</div>;
  const backHref = messagesHref(locationId), here = home.location.name;
  const pane = place.view === 'private' ? <PrivatePane key={place.id} userId={home.me.user_id} account={account} wide={wide} backHref={backHref} reload={reload} refresh={refresh}>{(key, older) => <PrivateRoom key={`${place.id}:${key.keyId}`} chatId={place.id} me={home.me.user_id} accountKey={key} older={older} wide={wide} backHref={backHref} onChanged={changed} />}</PrivatePane>
    : place.view === 'keys' ? <PrivatePane key="keys" userId={home.me.user_id} account={account} wide={wide} backHref={backHref} reload={reload} refresh={refresh} settings>{(_key, _older, startAgain) => <KeySettings userId={home.me.user_id} onChanged={reload} onStartAgain={startAgain} />}</PrivatePane>
      : place.view === 'post' ? <PostView key={place.id} me={home.me.user_id} id={place.id} onChanged={changed} onGone={() => { go({ view: 'home', id: '' }); changed(); }} />
        : place.view === 'new' ? <NewPost me={home.me.user_id} locationId={locationId} locationName={here} canPin={home.can_pin} canUrgent={home.can_urgent} onCancel={() => go({ view: 'home', id: '' })} onPosted={() => { go({ view: 'home', id: '' }); changed(); }} />
          : place.view === 'team' || wide ? <TeamRoom me={home.me.user_id} guest={home.me.guest} locationId={locationId} locationName={here} people={home.people_count} unread={home.team.unread} wide={wide} backHref={backHref} onChanged={changed} /> : null;
  // data-keeps-forms: the app's "unsent typing" question is not needed for moves inside this page, which keep it.
  return <div className={`msg${wide ? ' msg--wide' : ''}`} data-keeps-forms="" data-room={!wide && room ? '' : undefined} data-inner={!wide && place.view !== 'home' ? '' : undefined} onClick={follow}>
    {error !== '' && <p role="status" className="msg-offline">No connection. This may not be the latest. <button type="button" className="msg-link" onClick={() => void refresh()}>Try again</button></p>}
    {(wide || place.view === 'home') && <header className="msg-head"><div><h1>Messages</h1><p>{here}</p></div>{wide && <a className="module-button" href={messagesHref(locationId, 'new')}>New announcement</a>}</header>}
    {(wide || place.view === 'home') && <OtherStores here={locationId} stores={stores} initial={unread} />}
    <div className="msg-columns">
      {(wide || place.view === 'home') && <Home home={home} place={place} wide={wide} account={account} onOpen={go} />}
      {pane !== null && <div className={`msg-pane${!wide && !room ? ' msg-pane--page' : ''}`}>{!wide && !room && <a className="msg-back" href={backHref}>Back to messages</a>}{pane}</div>}</div></div>;
}

/** Private chat needs this person's own key: first set it up, or open it on this phone. */
function PrivatePane({ userId, account, wide, backHref, reload, refresh, settings = false, children }: {
  readonly settings?: boolean;
  readonly userId: string; readonly account: AccountKey; readonly wide: boolean; readonly backHref: string; readonly reload: () => void; readonly refresh: () => Promise<unknown>;
  readonly children: (key: DeviceKey, older: React.ReactNode, startAgain: () => void) => React.ReactNode;
}) {
  // Held until the last step is finished, so a refresh in between does not take the screen away.
  const [flow, setFlow] = useState<'setup' | 'again' | 'unlock' | null>(null);
  const done = async () => { await refresh(); reload(); setFlow(null); };
  const startAgain = () => setFlow('again');
  if (account.status === 'ready' && flow === null) return children(account.key, null, startAgain);
  // Only an older key here: the older messages can still be read, and the way back in is next to them.
  if (account.status === 'older' && flow === null && !settings) return children(account.key, <><StartedAgain /><p>You can read your older messages here. To write, open private chat with your newer code or your passkey.</p>
    <div className="msg-actions"><button type="button" className="module-button" onClick={() => setFlow('unlock')}>Open private chat here</button><button type="button" className="module-button module-button--secondary" onClick={() => setFlow('unlock')}>I don&rsquo;t have the newer code</button></div></>, startAgain);
  const inside = account.status === 'loading' && flow === null ? <p role="status" className="msg-note">Opening private chat…</p>
    : account.status === 'setup' || flow === 'setup' || flow === 'again' ? <KeySetup key={flow === 'again' ? 'again' : 'first'} userId={userId} again={flow === 'again'} onCancel={flow === 'again' ? () => setFlow(null) : undefined} onSaved={() => setFlow(now => now ?? 'setup')} onDone={() => void done()} onConflict={() => void done()} />
      : <KeyUnlock userId={userId} older={account.status === 'older'} onDone={() => void done()} onStartAgain={startAgain} />;
  return <div className="msg-page msg-keys">{!wide && <a className="msg-back" href={backHref}>Back to messages</a>}{!wide && <h1>Private chat</h1>}{inside}</div>;
}

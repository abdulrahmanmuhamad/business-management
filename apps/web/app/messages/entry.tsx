'use client';
import { useEffect, useState } from 'react';
import type { MsgPost } from '@bm/database';
import { OutlineIcon } from '@bm/ui';
import { API, apiGet } from './messages-api';
import { messagesChanged, useUnreadMessages } from './unread';

/**
 * The two ways into Messages that nobody has to look for (owner, 25 Dec 2026): a button in the top bar of every page,
 * next to the bell, and a card near the top of everyone's home page.
 */
export function MessagesButton({ href, active, initial }: { readonly href: string; readonly active: boolean; readonly initial?: string | undefined }) {
  const unread = useUnreadMessages(initial);
  return <a className="header-messages" href={href} aria-current={active ? 'page' : undefined} aria-label={unread === undefined ? 'Messages' : `Messages, ${unread} unread`}>
    <OutlineIcon name="messages" /><span className="header-messages__word" aria-hidden="true">Messages</span>{unread === undefined ? null : <span className="header-notifications__count" aria-hidden="true">{unread}</span>}
  </a>;
}

/** `selection`: a location id, or "all". The newest announcement not read yet shows by its title; that does not count as reading it. */
export function MessagesHomeCard({ selection }: { readonly selection: string }) {
  const unread = useUnreadMessages(undefined), [latest, setLatest] = useState<{ readonly at: string; readonly title: string } | null>(null);
  const one = selection !== '' && selection !== 'all';
  useEffect(() => { messagesChanged(); }, []);
  useEffect(() => {
    if (!one) return;
    let live = true;
    void apiGet<{ items: readonly MsgPost[] }>(`${API}/posts?location=${selection}`).then(page => { const post = page.items.find(item => item.unread && !item.removed); if (live) setLatest(post === undefined ? null : { at: selection, title: post.title }); }, () => undefined);
    return () => { live = false; };
  }, [one, selection, unread]);
  const title = latest?.at === selection ? latest.title : null;
  return <a className="home-messages" href={selection === '' ? '/messages' : `/messages?location=${selection}`}>
    <span className="home-messages__icon" aria-hidden="true"><OutlineIcon name="messages" /></span>
    <span className="home-messages__text"><strong>Messages</strong><span>{title !== null ? `New announcement: ${title}` : unread === undefined ? 'Announcements, team chat and private chat' : 'You have new messages'}</span></span>
    {unread === undefined ? <span aria-hidden="true" className="home-messages__go">→</span> : <span className="home-messages__count"><span aria-hidden="true">{unread}</span><span className="visually-hidden">{unread} unread</span></span>}
  </a>;
}

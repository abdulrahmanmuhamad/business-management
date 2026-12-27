'use client';
import { useState } from 'react';
import type { MsgPinnedPost } from '@bm/database';

export interface PinRow { readonly id: string; readonly who: string; readonly line: string; /** Who pinned it. */ readonly by: string }
export function PinIcon() {
  return <svg className="msg-pin__icon" aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M9 4h6l-1 6 3 3v2H7v-2l3-3z" /><path d="M12 15v6" /></svg>;
}
export interface PinnedThings { readonly posts: readonly MsgPinnedPost[]; readonly postHref: (id: string) => string; readonly pins: readonly PinRow[] }
/**
 * What is pinned, above the messages of a chat (owner, 27 Dec 2026). The store's pinned announcements always come first; one
 * of each shows until the person asks for all. Tapping an announcement opens it, tapping a message goes to it.
 */
export function PinnedBar({ posts, postHref, pins, onGo }: PinnedThings & { readonly onGo: (id: string) => void }) {
  const [all, setAll] = useState(false);
  const total = posts.length + pins.length, short = Math.min(1, posts.length) + Math.min(1, pins.length), more = total > short;
  if (total === 0) return null;
  return <section className="msg-pins" aria-label="Pinned">
    <ul>{(all ? posts : posts.slice(0, 1)).map(post => <li key={post.id}><a className="msg-pin msg-pin--post" href={postHref(post.id)}><PinIcon /><span className="msg-pin__text"><strong>{post.urgent ? 'Urgent announcement' : 'Announcement'}</strong><span>{post.title}</span></span></a></li>)}
      {(all ? pins : pins.slice(0, 1)).map(pin => <li key={pin.id}><button type="button" className="msg-pin" onClick={() => { setAll(false); onGo(pin.id); }}><PinIcon /><span className="msg-pin__text"><strong>{pin.who}</strong><span>{pin.line}</span><span className="visually-hidden">Pinned by {pin.by}</span></span></button></li>)}</ul>
    {more && <button type="button" className="msg-link msg-pins__more" aria-expanded={all} onClick={() => setAll(value => !value)}>{all ? 'Show less' : `Show all ${total} pinned`}</button>}
  </section>;
}

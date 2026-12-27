'use client';
import { useCallback, useState } from 'react';

/** Which message each unsent reply answers, by person and chat: only its id, in this tab's memory. It goes at sign-out. */
const kept = new Map<string, string>();
export function forgetReplies(): void { kept.clear(); }

/** `turn` goes up each time Reply is pressed, so the box takes the focus again. 0: brought back with the unsent words. */
export interface ReplyTarget { readonly id: string; readonly turn: number }
export function useReplyTarget(key: string): { readonly target: ReplyTarget | null; readonly answer: (id: string) => void; /** Brought back with unsent words that were kept on the phone. */ readonly bring: (id: string) => void; /** Lets go of `id`, or of whatever it is. */ readonly drop: (id?: string) => void } {
  const [state, setState] = useState<{ readonly key: string; readonly target: ReplyTarget | null }>(() => ({ key, target: restored(key) }));
  const answer = useCallback((id: string) => { kept.set(key, id); setState(now => ({ key, target: { id, turn: (now.target?.turn ?? 0) + 1 } })); }, [key]);
  const bring = useCallback((id: string) => { kept.set(key, id); setState({ key, target: { id, turn: 0 } }); }, [key]);
  const drop = useCallback((id?: string) => {
    if (id !== undefined && kept.get(key) !== id) return; // another message was picked meanwhile
    kept.delete(key); setState({ key, target: null });
  }, [key]);
  return { target: state.key === key ? state.target : restored(key), answer, bring, drop };
}
function restored(key: string): ReplyTarget | null { const id = kept.get(key); return id === undefined ? null : { id, turn: 0 }; }

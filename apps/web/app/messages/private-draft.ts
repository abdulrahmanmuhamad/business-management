'use client';
import { useEffect, useRef } from 'react';

/** Unsent private words, by person and chat, in this tab's memory only. They go with the page and at sign-out. */
const drafts = new Map<string, string>();
export function forgetPrivateDraft(key: string): void { drafts.delete(key); }
export function forgetPrivateDrafts(): void { drafts.clear(); }

/** `key` null: not a private chat. */
export function usePrivateDraft(key: string | null, text: string, restore: (text: string) => void): void {
  const put = useRef(restore), landing = useRef(false);
  useEffect(() => { put.current = restore; });
  useEffect(() => {
    if (key === null) return;
    const kept = drafts.get(key);
    if (kept !== undefined) { landing.current = true; put.current(kept); }
    // Leaving the page loses the words: the browser asks first.
    const leaving = (event: BeforeUnloadEvent) => { if (drafts.has(key)) event.preventDefault(); };
    window.addEventListener('beforeunload', leaving);
    return () => window.removeEventListener('beforeunload', leaving);
  }, [key]);
  useEffect(() => {
    if (key === null) return;
    if (landing.current && text === '') return; // the kept words are on their way into the box
    landing.current = false;
    if (text.trim() === '') drafts.delete(key); else drafts.set(key, text);
  }, [key, text]);
}

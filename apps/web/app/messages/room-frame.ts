'use client';
import { useEffect } from 'react';

/**
 * An open chat on a phone fills exactly what can be seen (owner, 27 Dec 2026). With the keyboard open that is less than the
 * page, and browsers differ in what they then shrink or slide, which left the header cut off and a gap under the message
 * box. So the chat is fixed in place and takes its top and height from the visible part itself; the page behind can't scroll.
 */
export function useRoomFrame(open: boolean): void {
  useEffect(() => {
    const view = window.visualViewport, root = document.documentElement;
    if (!open || view === null) return;
    const fit = () => {
      if (view.scale > 1.01) return; // zoomed in with two fingers: leave the page as it is
      root.style.setProperty('--msg-top', `${Math.max(0, Math.round(view.offsetTop))}px`);
      root.style.setProperty('--msg-height', `${Math.round(view.height)}px`);
      root.toggleAttribute('data-msg-short', view.height < 520); // the keyboard is open: one pinned line is enough
    };
    window.scrollTo(0, 0); fit();
    view.addEventListener('resize', fit); view.addEventListener('scroll', fit);
    return () => { view.removeEventListener('resize', fit); view.removeEventListener('scroll', fit); root.style.removeProperty('--msg-top'); root.style.removeProperty('--msg-height'); root.removeAttribute('data-msg-short'); };
  }, [open]);
}

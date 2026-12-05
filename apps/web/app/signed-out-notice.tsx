"use client";
import { useEffect, useState } from "react";

/** Raised by apiGet/apiSend when the server answers 401 (FX-02). */
export const signedOutEvent = "bm:signed-out";

/**
 * FX-02 / UX-07: when any request finds the sign-in has ended, say so once and offer Sign in. Protected reads clear
 * their own data on 401 (useAuthorizedRead); this only gives the person the way back.
 */
export function SignedOutNotice() {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    const show = () => { if (!window.location.pathname.startsWith("/sign-in")) setShown(true); };
    window.addEventListener(signedOutEvent, show);
    return () => window.removeEventListener(signedOutEvent, show);
  }, []);
  if (!shown) return null;
  return <div className="signed-out-notice" role="alert">
    <span>Your sign-in ended. Anything not yet saved on this screen was not sent.</span>
    <a className="module-button" href="/sign-in">Sign in</a>
  </div>;
}

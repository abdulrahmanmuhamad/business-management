"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** "Mark as read" / "Mark as unread" on one change (owner, 23 Nov 2026; Codex NTF-05). Only his own read marks change. */
export function MarkRead({ id, read }: { readonly id: string; readonly read: boolean }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  return <>
    <button type="button" className="acct-button acct-button--plain" disabled={busy} onClick={async () => {
      setBusy(true); setFailed(false);
      const response = await fetch(`/api/v1/accountant/changes/${read ? "unseen" : "seen"}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [id] }) }).catch(() => null);
      setBusy(false);
      if (response?.ok) router.refresh(); else setFailed(true);
    }}>{busy ? "Saving…" : read ? "Mark as unread" : "Mark as read"}</button>
    {failed ? <span role="alert" className="acct-small" style={{ alignSelf: "center" }}>Could not save. Try again.</span> : null}
  </>;
}

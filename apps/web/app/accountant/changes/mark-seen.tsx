"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

/** "Mark as seen" on one change (canvas "Changes"). */
export function MarkSeen({ id }: { readonly id: string }) {
  const router = useRouter();
  const [busy, setBusy] = useState(false), [failed, setFailed] = useState(false);
  return <>
    <button type="button" className="acct-button acct-button--plain" disabled={busy} onClick={async () => {
      setBusy(true); setFailed(false);
      const response = await fetch("/api/v1/accountant/changes/seen", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ids: [id] }) }).catch(() => null);
      setBusy(false);
      if (response?.ok) router.refresh(); else setFailed(true);
    }}>{busy ? "Saving…" : "Mark as seen"}</button>
    {failed ? <span role="alert" className="acct-small" style={{ alignSelf: "center" }}>Could not save. Try again.</span> : null}
  </>;
}

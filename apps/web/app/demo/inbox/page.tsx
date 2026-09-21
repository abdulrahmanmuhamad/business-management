import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { loopbackDemoRequest } from "../../../lib/demo-boundary";
import { listCapturedOtps } from "../../../lib/otp-transport";

export const dynamic = "force-dynamic";

export default async function DemoInboxPage() {
  if (!loopbackDemoRequest(await headers())) notFound();
  const codes = listCapturedOtps();
  return (
    <main className="demo-utility">
      <header className="demo-utility__header">
        <div><p className="eyebrow">Loopback-only Owner Demo</p><h1>One-time code inbox</h1></div>
        <div className="demo-utility__links"><Link href="/sign-in">Sign in</Link><Link href="/demo/accounts">Account sheet</Link></div>
      </header>
      <p className="demo-notice">Only codes created by this isolated local demo process appear here. Request a new code after every reset or use.</p>
      {codes.length === 0 ? <div className="demo-empty" role="status">No codes yet. Open Sign in and request one for a demo account.</div> : (
        <div className="demo-code-list">
          {codes.map((code) => {
            const state = code.state;
            return <article className="demo-code" key={code.email}>
              <div><strong>{code.email}</strong><span>{code.type.replaceAll("-", " ")}</span></div>
              <code aria-label={`One-time code for ${code.email}`}>{code.otp}</code>
              <span className={`demo-code__state demo-code__state--${state.toLowerCase()}`}>{state}</span>
              <small>Expires {new Date(code.expiresAt).toLocaleTimeString()}</small>
            </article>;
          })}
        </div>
      )}
    </main>
  );
}

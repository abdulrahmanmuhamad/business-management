import type { Metadata } from "next";
import "../legal.css";

export const metadata: Metadata = { title: "Terms of use · Business Management" };

/** End-user license (owner, 21 Nov 2026): the terms page Intuit asks for. */
export default function TermsPage() {
  return <main className="legal">
    <h1>Terms of use</h1>
    <p className="legal__meta">Business Management · last updated 21 November 2026</p>
    <p>Business Management is a private app. Only people invited by the business that runs it may use it, and only for that business&apos;s work.</p>
    <h2>Using the app</h2>
    <ul>
      <li>Keep your sign-in to yourself. Everything you do is recorded with your name.</li>
      <li>Enter true numbers and photos. Mistakes are fixed through the app, where the change is kept.</li>
      <li>An accountant can look and download, and send closed months to the business&apos;s own QuickBooks companies. He cannot change the business&apos;s records.</li>
    </ul>
    <h2>QuickBooks</h2>
    <p>Connecting a QuickBooks Online company lets the app write journal entries for closed months to that company. You can disconnect at any time from the app or from QuickBooks. QuickBooks is Intuit&apos;s service and its own terms apply to it.</p>
    <h2>No warranty</h2>
    <p>The app is provided as is. Check the numbers before you rely on them for taxes or filings.</p>
    <h2>Questions</h2>
    <p>Contact the business owner who invited you.</p>
  </main>;
}

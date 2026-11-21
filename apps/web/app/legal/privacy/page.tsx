import type { Metadata } from "next";
import "../legal.css";

export const metadata: Metadata = { title: "Privacy policy · Business Management" };

/** Privacy policy (owner, 21 Nov 2026): the page Intuit asks for before real QuickBooks companies can connect. */
export default function PrivacyPage() {
  return <main className="legal">
    <h1>Privacy policy</h1>
    <p className="legal__meta">Business Management · last updated 21 November 2026</p>
    <p>Business Management is a private app a business uses to run its own gas stations and restaurants. Only people the business invites can sign in.</p>
    <h2>What we keep</h2>
    <ul>
      <li>The business&apos;s own records: sales, fuel, payouts, pay, cash, lottery and the receipt photos its staff upload.</li>
      <li>For each person who signs in: name, email address and sign-in records.</li>
      <li>For QuickBooks: the business&apos;s Intuit app keys and, for each connected QuickBooks company, its company ID and sign-in tokens. Keys and tokens are stored encrypted.</li>
    </ul>
    <h2>What we do with QuickBooks</h2>
    <p>When the business&apos;s accountant connects a QuickBooks Online company, the app reads that company&apos;s name and chart of accounts (to match lines to accounts) and writes journal entries for months the business has closed. It reads nothing else from QuickBooks and never deletes anything it did not write.</p>
    <h2>Sharing</h2>
    <p>We do not sell or share data. It is sent only to the services needed to run the app: email delivery for sign-in codes and notices, and QuickBooks when the accountant connects a company.</p>
    <h2>Keeping and removing data</h2>
    <p>Records stay as long as the business uses the app. Disconnecting a QuickBooks company removes its tokens here and tells Intuit to revoke them. To ask about or remove your data, contact the business owner who invited you.</p>
    <h2>Security</h2>
    <p>The app uses encrypted connections, private storage for photos, per-business separation of data, and a record of who did what.</p>
  </main>;
}

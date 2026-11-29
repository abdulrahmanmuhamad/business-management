import type { Metadata } from "next";
import "../legal.css";

export const metadata: Metadata = { title: "Privacy policy · Business Management" };

/**
 * Privacy policy (owner, 21 Nov 2026; updated 27 Nov 2026 for audit SEC209-03 and owner decision 8): run by
 * Elghanam INC, contact Elghanaminc@gmail.com, and it now says which outside services receive which data, including
 * the AI reading of receipt, POS report and fuel invoice photos.
 */
export default function PrivacyPage() {
  return <main className="legal">
    <h1>Privacy policy</h1>
    <p className="legal__meta">Business Management · Elghanam INC · last updated 27 November 2026</p>
    <p>Business Management is a private app that Elghanam INC uses to run its own gas stations and restaurants. Only people the business invites can sign in.</p>
    <h2>Who is responsible</h2>
    <p>Elghanam INC runs this app and decides how its data is used. Questions or requests about your data: <a href="mailto:Elghanaminc@gmail.com">Elghanaminc@gmail.com</a>.</p>
    <h2>What we keep</h2>
    <ul>
      <li>The business&apos;s own records: sales, fuel, payouts, pay, hours, cash, lottery, and the photos and documents staff upload (receipts, POS reports, fuel invoices, delivery papers).</li>
      <li>For each person who signs in: name, email address, sign-in records and the work records they enter.</li>
      <li>For QuickBooks: the business&apos;s Intuit app keys and, for each connected QuickBooks company, its company ID and sign-in tokens. Keys and tokens are stored encrypted.</li>
    </ul>
    <h2>Reading photos with AI</h2>
    <p>To save staff from typing numbers in, when AI reading is turned on the app sends the photo or PDF of a PNC receipt, a POS report or a fuel delivery invoice to Anthropic&apos;s Claude AI service, with instructions for what to read. For POS reports it also sends the station&apos;s fuel grade names. The whole image is sent as it is: anything printed on it, such as a cashier&apos;s name or number, a vendor&apos;s name or account details, is part of what is sent. Nothing else from the app&apos;s records is added.</p>
    <p>Anthropic receives this as a service provider under its commercial terms for the business&apos;s account. How long Anthropic keeps it and how it is used are set by those terms and the account&apos;s settings; ask Elghanam INC (Elghanaminc@gmail.com) for the current terms. When the AI reader is turned off, PNC receipts are read on the app&apos;s own server and POS reports and invoices are typed in by staff, so nothing is sent.</p>
    <p>The numbers read are always checked against the business&apos;s own records, and a person reviews anything that does not match.</p>
    <h2>What we do with QuickBooks</h2>
    <p>When the business&apos;s accountant connects a QuickBooks Online company, the app reads that company&apos;s name and chart of accounts (to match lines to accounts) and writes journal entries for months the business has closed. It reads nothing else from QuickBooks and never deletes anything it did not write.</p>
    <h2>Who else receives data</h2>
    <p>We do not sell data or share it for advertising. It goes only to the services needed to run the app:</p>
    <ul>
      <li><strong>Anthropic</strong> (Claude): the photos described above, when the AI reader is on.</li>
      <li><strong>Resend</strong> (email delivery): sign-in codes, and notices that say only &ldquo;Business Management update, sign in to review&rdquo;, with no business details.</li>
      <li><strong>Phone and browser push services</strong> (for example Apple, Google or Mozilla): the same short notice, with no business details.</li>
      <li><strong>Intuit</strong> (QuickBooks): journal entries for closed months, only when the accountant connects a company.</li>
      <li><strong>Our hosting provider</strong>: the servers and encrypted backups the app runs on.</li>
      <li>The business&apos;s accountant, if the owner invites one, sees only the stations and areas the owner allows.</li>
    </ul>
    <h2>Keeping and removing data</h2>
    <p>Records stay as long as the business uses the app, because the business needs them for its books and taxes. A closed month keeps a fixed copy of its numbers. Disconnecting a QuickBooks company removes its tokens here and tells Intuit to revoke them. To ask about or remove your data, email <a href="mailto:Elghanaminc@gmail.com">Elghanaminc@gmail.com</a>.</p>
    <h2>Security</h2>
    <p>The app uses encrypted connections, private storage for photos, separation of each business&apos;s data, encrypted backups, and a record of who did what.</p>
  </main>;
}

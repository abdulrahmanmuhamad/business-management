import type { Metadata } from "next";
import "../../legal/legal.css";

export const metadata: Metadata = { title: "QuickBooks disconnected · Business Management" };

/** Intuit's Disconnect URL (owner, 21 Nov 2026): shown after a company is disconnected from inside QuickBooks. */
export default function QuickbooksDisconnectedPage() {
  return <main className="legal">
    <h1>QuickBooks is disconnected</h1>
    <p>This QuickBooks company is no longer connected to Business Management. Nothing already in QuickBooks was changed.</p>
    <p>To send months again, sign in and open <a href="/accountant/quickbooks">QuickBooks</a>, then press <strong>Connect QuickBooks</strong> for the location.</p>
  </main>;
}

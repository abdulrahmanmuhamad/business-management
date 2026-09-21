import Link from "next/link";
import { headers } from "next/headers";
import { notFound } from "next/navigation";
import { loopbackDemoRequest } from "../../../lib/demo-boundary";

const accounts = [
  ["Olivia Harbor","owner@harbor-demo.invalid","Primary Owner","Home","Both Harbor locations","Full owner journey"],
  ["Priya Lantern","partner@harbor-demo.invalid","Partner","Home","Both Harbor locations","Delegation and owner protection"],
  ["Marcus Reed","manager@harbor-demo.invalid","Manager","Home","Maple Harbor Fuel","Scoped operations and schedule"],
  ["Elena Park","employee@harbor-demo.invalid","Employee","Home","Maple Harbor Fuel","Current coverage and Payroll privacy"],
  ["Wendy Welcome","welcome@harbor-demo.invalid","Pending","Pending assignment","None","No-data welcome state"],
  ["Avery Admin","admin-none@platform-demo.invalid","Administrator, no grant","Pending assignment","None","Request support"],
  ["Riley Read","admin-read@platform-demo.invalid","READ ONLY support","Support chooser","Maple Harbor Fuel","Bounded read-only support"],
  ["Finley Full","admin-full@platform-demo.invalid","FULL support","Support chooser","Maple Harbor Fuel","Bounded full support"],
  ["June Juniper","owner@juniper-demo.invalid","Primary Owner","Home","Juniper Kitchen","Cross-tenant isolation"]
] as const;

export default async function DemoAccountsPage() {
  if (!loopbackDemoRequest(await headers())) notFound();
  return <main className="demo-utility">
    <header className="demo-utility__header"><div><p className="eyebrow">Loopback-only Owner Demo</p><h1>Account sheet</h1></div>
      <div className="demo-utility__links"><Link href="/sign-in">Sign in</Link><Link href="/demo/inbox">OTP inbox</Link></div></header>
    <p className="demo-notice">Use the fictional email, request a fresh one-time code, then retrieve it from the local inbox. No passwords or reusable credentials exist.</p>
    <div className="table-scroll demo-account-table"><table className="data-table"><thead><tr><th>Name / email</th><th>Role</th><th>Landing</th><th>Scope</th><th>Show</th></tr></thead>
      <tbody>{accounts.map((account) => <tr key={account[1]}><td data-label="Account"><strong>{account[0]}</strong><span>{account[1]}</span></td><td data-label="Role">{account[2]}</td><td data-label="Landing">{account[3]}</td><td data-label="Scope">{account[4]}</td><td data-label="Show">{account[5]}</td></tr>)}</tbody></table></div>
  </main>;
}

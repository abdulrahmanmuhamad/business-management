import { redirect } from "next/navigation";
import { authenticatedContext } from "../../../lib/server-context";
import { SecurityControls } from "./security-controls";

export default async function SecurityPage() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  return (
    <main>
      <p className="eyebrow">Account</p>
      <h1>Security</h1>
      <p>{current.session.user.email}</p>
      <SecurityControls />
    </main>
  );
}

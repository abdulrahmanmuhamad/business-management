import Link from "next/link";
import { redirect } from "next/navigation";
import { authenticatedContext } from "../lib/server-context";

export default async function Home() {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (current.policy.pending) redirect("/pending");
  return (
    <main>
      <p className="eyebrow">Business Management</p>
      <h1>Access foundation</h1>
      {current.policy.support === undefined ? null : (
        <p className="support-indicator" role="status">
          Support access active · {current.policy.support.mode} · actions remain attributed to your administrator identity
        </p>
      )}
      <p>Signed in as {current.session.user.email}.</p>
      <nav aria-label="Authorized locations">
        <Link href="/account/security">Account security</Link>
        {current.policy.locations.map((location) => (
          <Link key={location.locationId} href={`/api/v1/locations/${location.locationId}/about`}>
            {location.name} · {location.role.replace("_", " ")}
          </Link>
        ))}
      </nav>
      <p className="muted">Operational workflows begin in later milestones and are intentionally unavailable here.</p>
    </main>
  );
}

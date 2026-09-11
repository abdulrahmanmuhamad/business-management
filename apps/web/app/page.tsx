import { HealthBadge } from "@bm/ui";

export default function Home() {
  return (
    <main>
      <p className="eyebrow">BM-005</p>
      <h1>Business Management foundation</h1>
      <p>The local web surface is running. Database readiness is available at the readiness endpoint.</p>
      <HealthBadge label="Web" ready />
    </main>
  );
}


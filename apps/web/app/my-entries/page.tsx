import { BusinessShell } from "../business-shell";
import { LotteryHistory } from "./lottery-history";
import { EbtHistory } from "./ebt-history";
import { MyEntriesClient } from "./my-entries-client";
import { FuelHistory } from './fuel-history';

interface MyEntriesPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function MyEntriesPage({ searchParams }: MyEntriesPageProps) {
  return (
    <BusinessShell active="my_entries" searchParams={searchParams}>
      {({ current, role }) => <div key={`${current.session.user.id}:${current.policy.tenantId ?? "none"}`}><MyEntriesClient /><FuelHistory/><EbtHistory canConfirmLarge={["manager","partner","primary_owner"].includes(role)}/><LotteryHistory canConfirmLarge={["manager","partner","primary_owner"].includes(role)}/></div>}
    </BusinessShell>
  );
}

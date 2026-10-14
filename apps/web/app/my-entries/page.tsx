import { BusinessShell } from "../business-shell";
import { LotteryHistory } from "./lottery-history";
import { EbtHistory } from "./ebt-history";
import { MyEntriesClient } from "./my-entries-client";

interface MyEntriesPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function MyEntriesPage({ searchParams }: MyEntriesPageProps) {
  return (
    <BusinessShell active="my_entries" searchParams={searchParams}>
      {({ current }) => <><LotteryHistory/><EbtHistory/><MyEntriesClient key={`${current.session.user.id}:${current.policy.tenantId ?? "none"}`} /></>}
    </BusinessShell>
  );
}

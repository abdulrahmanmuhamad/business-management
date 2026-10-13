import { BusinessShell } from "../business-shell";
import { EbtHistory } from "./ebt-history";
import { MyEntriesClient } from "./my-entries-client";

interface MyEntriesPageProps {
  readonly searchParams: Promise<{ readonly location?: string | readonly string[] }>;
}

export default async function MyEntriesPage({ searchParams }: MyEntriesPageProps) {
  return (
    <BusinessShell active="my_entries" searchParams={searchParams}>
      {({ current }) => <><EbtHistory/><MyEntriesClient key={`${current.session.user.id}:${current.policy.tenantId ?? "none"}`} /></>}
    </BusinessShell>
  );
}

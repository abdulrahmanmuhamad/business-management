import { readAuthorizedLocationAbout } from "@bm/database";
import type { BusinessShellState } from "../app/business-shell";
import { policyPool } from "./server-context";

/** The location's IANA time zone (for "today" on screens), or undefined when it cannot be read. */
export async function readLocationTimezone(current: BusinessShellState["current"], locationId: string): Promise<string | undefined> {
  try {
    const about = await readAuthorizedLocationAbout(policyPool(), {
      tenantId: current.policy.tenantId as string,
      actorUserId: current.session.user.id,
      locationId,
      ...(current.policy.supportGrantId === undefined ? {} : { supportGrantId: current.policy.supportGrantId })
    });
    return about?.timezone;
  } catch {
    return undefined;
  }
}

/** Server component: reads the location's time zone once and hands it to the screen. */
export async function WithLocationTimezone({ current, locationId, children }: {
  readonly current: BusinessShellState["current"];
  readonly locationId: string;
  readonly children: (timezone: string | undefined) => React.ReactNode;
}) {
  return <>{children(await readLocationTimezone(current, locationId))}</>;
}

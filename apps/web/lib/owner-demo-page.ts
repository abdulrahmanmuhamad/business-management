import { redirect } from "next/navigation";
import { authenticatedContext } from "./server-context";
import { authorizedShellLocations } from "./ui-shell-server";
import { resolveLocationSelection } from "./ui-shell";

export async function ownerDemoPageContext(
  searchParams: Promise<{ readonly location?: string | readonly string[] }>,
  path: string
) {
  const current = await authenticatedContext();
  if (current === null) redirect("/sign-in");
  if (current.policy.pending) redirect("/pending");
  const values = await searchParams;
  const requested = typeof values.location === "string" ? values.location : values.location === undefined ? undefined : "invalid-selection";
  const locations = await authorizedShellLocations(current);
  const selection = resolveLocationSelection(locations, requested);
  if (selection.invalidRequest) {
    const query = selection.value === "" ? "" : `?${new URLSearchParams({ location: selection.value }).toString()}`;
    redirect(`${path}${query}`);
  }
  return { current, locations, selection };
}

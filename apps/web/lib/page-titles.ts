import type { ShellRole } from "./ui-shell";

/** Page names used by the Back link and breadcrumb. Presentation only. */
export function workspaceLabel(role: ShellRole): string {
  switch (role) {
    case "employee": return "My workspace";
    case "primary_owner": return "Primary owner workspace";
    case "partner": return "Partner workspace";
    case "manager": return "Location manager workspace";
    case "support": return "Support workspace";
  }
}

const operationsModules: Record<string, string> = {
  pnc: "PNC reports", fuel: "Fuel", ebt: "EBT", lottery: "Lottery", pos: "POS reports"
};
const administrationViews: Record<string, string> = {
  people: "People & access", locations: "Locations", entities: "Legal entities", modules: "Operational setup", support: "Support access"
};

const messageViews: Record<string, string> = {
  team: "Team chat", private: "Private chat", post: "Announcement", new: "New announcement", keys: "Private chat settings"
};

export function pageTitle(pathname: string, search: string, role: ShellRole): string {
  const query = new URLSearchParams(search);
  const employee = role === "employee";
  if (pathname === "/") return employee ? "My day" : "Overview";
  if (pathname === "/categories") return "Categories";
  if (pathname === "/vendors") return "Vendors";
  if (pathname === "/documents") return "Documents";
  // Never a person's name or any message text: the address and title of a private chat stay plain.
  if (pathname === "/messages") return messageViews[query.get("view") ?? ""] ?? "Messages";
  if (pathname === "/documents/licenses") return "Licenses & permits";
  if (pathname === "/operations") return operationsModules[query.get("module") ?? ""] ?? (employee ? "Transactions" : "Operations");
  if (pathname === "/administration") return query.get("screen") === "pattern" ? "Shift pattern" : administrationViews[query.get("view") ?? ""] ?? "Administration";
  if (pathname === "/operations/invoice") return "Delivery invoice";
  if (pathname === "/pos") return "POS reports";
  if (pathname === "/pos/live") return "Live sales";
  if (pathname === "/my-entries") return "My entries";
  if (pathname === "/schedule") return employee ? "My schedule" : "Schedule";
  if (pathname === "/workforce") return employee ? "My hours" : "Hours";
  if (pathname === "/pay") return employee ? "My pay" : "Pay";
  if (pathname === "/reports") return "Reports";
  if (pathname === "/settings") return "Location settings";
  if (pathname === "/settings/fuel") return "Fuel earnings";
  if (pathname === "/settings/register") return "Register connection";
  if (pathname === "/workspace") return "My workspace";
  if (pathname === "/notifications") return "Notifications";
  if (pathname === "/account/security") return employee ? "My account" : "Account security";
  return "Page";
}

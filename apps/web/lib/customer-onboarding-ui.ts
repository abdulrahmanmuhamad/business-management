/** Server-only exposure gate for the controlled customer-setup UI; no public signup. */
export function customerOnboardingUiAllowed(userId: string, environment: NodeJS.ProcessEnv = process.env): boolean {
  if (environment.CUSTOMER_ONBOARDING_UI_ENABLED !== "true") return false;
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu.test(userId)) return false;
  const allowed = (environment.CUSTOMER_ONBOARDING_UI_ALLOWED_USERS ?? "").split(",").map((id) => id.trim());
  // Before provisioning there is no tenant to allowlist. The operator and intended
  // owner each need their own exact configured identity; wildcards never enable it.
  return allowed.includes(userId);
}

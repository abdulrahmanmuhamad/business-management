import { describe, expect, it } from "vitest";
import { customerOnboardingUiAllowed } from "../../apps/web/lib/customer-onboarding-ui";

const operator = "10000000-0000-4000-8000-000000000001", owner = "20000000-0000-4000-8000-000000000001", stranger = "30000000-0000-4000-8000-000000000001";
describe("server customer onboarding exposure gate", () => {
  it("defaults off and requires both exact flag and explicit identity membership", () => {
    expect(customerOnboardingUiAllowed(operator, {})).toBe(false);
    expect(customerOnboardingUiAllowed(operator, { CUSTOMER_ONBOARDING_UI_ENABLED: "true" })).toBe(false);
    expect(customerOnboardingUiAllowed(operator, { CUSTOMER_ONBOARDING_UI_ENABLED: "false", CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: operator })).toBe(false);
    expect(customerOnboardingUiAllowed(operator, { CUSTOMER_ONBOARDING_UI_ENABLED: "1", CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: operator })).toBe(false);
  });
  it("allows separately listed actual operator/owner identities without wildcard or prefix authority", () => {
    const config = { CUSTOMER_ONBOARDING_UI_ENABLED: "true", CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: ` ${operator},${owner} ` };
    expect(customerOnboardingUiAllowed(operator, config)).toBe(true); expect(customerOnboardingUiAllowed(owner, config)).toBe(true);
    expect(customerOnboardingUiAllowed(stranger, config)).toBe(false);
    for (const list of ["*", "all", operator.slice(0, -1), `${operator}x`, "", `not-${operator}`]) expect(customerOnboardingUiAllowed(operator, { ...config, CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: list })).toBe(false);
    expect(customerOnboardingUiAllowed("*", { ...config, CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: "*" })).toBe(false);
  });
  it("a server-side kill immediately denies new UI/HTTP authorization without changing existing business data", () => {
    const config = { CUSTOMER_ONBOARDING_UI_ENABLED: "true", CUSTOMER_ONBOARDING_UI_ALLOWED_USERS: operator };
    expect(customerOnboardingUiAllowed(operator, config)).toBe(true);
    config.CUSTOMER_ONBOARDING_UI_ENABLED = "false";
    expect(customerOnboardingUiAllowed(operator, config)).toBe(false);
  });
});

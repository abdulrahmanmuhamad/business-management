import { ownCustomerOnboardingGET } from "../../../../../../lib/customer-onboarding-routes";
export async function GET(request: Request, context: { params: Promise<{ setupId: string }> }) {
  return ownCustomerOnboardingGET(request, (await context.params).setupId);
}

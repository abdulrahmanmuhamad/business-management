import { customerOnboardingGET, customerOnboardingPOST } from "../../../../../lib/customer-onboarding-routes";
export async function GET(request: Request) { return customerOnboardingGET(request); }
export async function POST(request: Request) { return customerOnboardingPOST(request); }

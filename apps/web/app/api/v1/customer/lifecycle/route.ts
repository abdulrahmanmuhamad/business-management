import { customerLifecycleGET } from "../../../../../lib/customer-routes";
export async function GET(request: Request) { return customerLifecycleGET(request); }

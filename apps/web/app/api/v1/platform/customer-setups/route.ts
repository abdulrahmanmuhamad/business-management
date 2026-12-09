import { customerSetupsPOST } from "../../../../../lib/customer-routes";
export async function POST(request: Request) { return customerSetupsPOST(request); }

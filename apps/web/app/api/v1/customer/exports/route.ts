import { customerExportsGET, customerExportsPOST } from "../../../../../lib/customer-export-routes";
export async function GET(request: Request) { return customerExportsGET(request); }
export async function POST(request: Request) { return customerExportsPOST(request); }

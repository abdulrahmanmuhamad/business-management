import { payEmployeePeriodsGET, payEmployeePOST } from "../../../../../../lib/pay-routes";

/** Operations "Employee payment": the same pay command as Team Pay (audit FIN-A, migration 195). */
export async function GET(request: Request, context: { params: Promise<{ locationId: string }> }) {
  return payEmployeePeriodsGET(request, (await context.params).locationId);
}
export async function POST(request: Request, context: { params: Promise<{ locationId: string }> }) {
  return payEmployeePOST(request, (await context.params).locationId);
}

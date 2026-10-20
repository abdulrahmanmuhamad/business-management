import { pncComparisonRoute } from '../../../../../../../../lib/pnc-reconciliation-routes';
export const dynamic='force-dynamic';
export const GET=(request:Request,context:Parameters<typeof pncComparisonRoute>[1])=>pncComparisonRoute(request,context,'overview');

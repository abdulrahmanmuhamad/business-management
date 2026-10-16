import { pncRoute } from '../../../../../../lib/pnc-routes';
export function GET(request:Request,context:Parameters<typeof pncRoute>[1]){return pncRoute(request,context,'settings');}
export function PUT(request:Request,context:Parameters<typeof pncRoute>[1]){return pncRoute(request,context,'settings');}

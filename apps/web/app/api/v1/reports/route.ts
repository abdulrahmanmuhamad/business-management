export {reportPOST as POST} from '../../../../lib/report-routes';
import {reportDiscoveryGET} from '../../../../lib/report-discovery-routes';
export const GET=(request:Request)=>reportDiscoveryGET(request);

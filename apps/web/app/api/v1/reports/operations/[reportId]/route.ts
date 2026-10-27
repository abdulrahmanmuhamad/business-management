import {reportGET} from '../../../../../../lib/report-routes';
export const GET=(request:Request,context:{params:Promise<{reportId:string}>})=>reportGET(request,context,'status');

import {reportDiscoveryGET} from '../../../../../../lib/report-discovery-routes';

export function GET(request: Request, context: {params: Promise<{reportId: string}>}) {
  return reportDiscoveryGET(request, context);
}

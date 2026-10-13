import { fuelDiscovery,fuelMutation } from '../../../../../../../lib/fuel-routes';
export const GET=fuelDiscovery('contributions');
export const POST=fuelMutation('create');

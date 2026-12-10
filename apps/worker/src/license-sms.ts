import { authorizeLicenseSms, claimLicenseSms, scheduleLicenseSms, settleLicenseSms, type DatabasePool } from '@bm/database';
import type { SmsTransport } from '@bm/integrations';

export async function processOneLicenseSms(pool: DatabasePool, transport: SmsTransport, origin: string) {
  await scheduleLicenseSms(pool);
  const claim = await claimLicenseSms(pool); if (claim.status !== 'claimed') return claim;
  const final = await authorizeLicenseSms(pool, claim.id, claim.token); if (final.status !== 'claimed') return final;
  if (!/^https:\/\/[a-z0-9.-]+$/u.test(origin)) {
    await settleLicenseSms(pool, final.id, final.token, 'suppressed', null); return { status: 'suppressed' as const };
  }
  // Record contents remain behind the authenticated destination rather than on lock screens.
  const link = `${origin}/documents/licenses?location=${encodeURIComponent(final.location_id)}&license=${encodeURIComponent(final.license_id)}`;
  let outcome;
  try {
    outcome = await transport.send({ to: final.phone, body: `Fuel Hub: A license renewal reminder is ready. Sign in: ${link} Reply STOP to opt out, HELP for help.`,
      phoneVerified: true, optedIn: true, currentlyAuthorized: true, optedOut: false, deliveryId: final.id });
  } catch { outcome = { status: 'unknown' as const }; }
  const result = outcome.status === 'accepted' ? 'accepted' : outcome.status === 'unknown' ? 'unknown'
    : ['suppressed', 'opted_out', 'disabled'].includes(outcome.status) ? 'suppressed' : 'failed';
  await settleLicenseSms(pool, final.id, final.token, result, outcome.status === 'accepted' ? outcome.messageSid : null);
  return { status: result };
}

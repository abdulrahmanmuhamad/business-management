import { PlatformClient } from './platform-client';
import { authenticatedContext } from '../../lib/server-context';
import { customerOnboardingUiAllowed } from '../../lib/customer-onboarding-ui';
export default async function PlatformPage() {
  const current = await authenticatedContext().catch(() => null);
  const setup = current?.policy.platformAdministrator === true && !current.policy.support && !current.policy.supportGrantId
    && typeof current.session.session.selectedSupportGrantId !== 'string' && customerOnboardingUiAllowed(current.session.user.id);
  return <main className="page-card pending-shell"><nav className="return-navigation" aria-label="Page return navigation"><a className="back-link" href="/pending">← Back to your account status</a></nav><PlatformClient />
    {setup && <a className="module-button module-button--secondary" href="/customer-setup">Set up a customer</a>}
    <a className="text-link" href="/account/security">Account security</a></main>;
}

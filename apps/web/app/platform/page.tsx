import { PlatformClient } from './platform-client';
export default function PlatformPage() { return <main className="page-card pending-shell"><nav className="return-navigation" aria-label="Page return navigation"><a className="back-link" href="/pending">← Back to your account status</a></nav><PlatformClient /><a className="text-link" href="/account/security">Account security</a></main>; }

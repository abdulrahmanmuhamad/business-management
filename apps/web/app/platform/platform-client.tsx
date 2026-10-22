'use client';
import { SupportBootstrapClient } from '../pending/support-bootstrap-client';
import { useAuthorizedRead } from '../use-authorized-read';
export function PlatformClient() {
  const read = useAuthorizedRead<{ status: string; database: string }>('/api/v1/platform/health');
  return <><p className="module-eyebrow">Platform administration</p><h1>Technical dashboard</h1><p>Business information requires active owner-approved support access.</p>
    {read.loading && <p role="status">Checking technical health…</p>}{read.error && <p role="alert">{read.error}</p>}
    {read.data && <section className="module-card"><h2>System health</h2><p>Application: {read.data.status}. Database: {read.data.database}.</p></section>}
    <button className="module-button module-button--secondary" disabled={read.loading} onClick={() => void read.refresh()}>Retry technical health</button>{read.data && <SupportBootstrapClient />}</>;
}

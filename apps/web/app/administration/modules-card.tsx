'use client';
import { useAuthorizedRead } from '../use-authorized-read';
import { LastChanged } from './last-changed';
import { useConfigurationCommand } from '../settings/operational-configuration';

function ModuleRow({ locationId, module, title, note }: {
  readonly locationId: string; readonly module: 'ebt' | 'lottery'; readonly title: string; readonly note: string;
}) {
  const url = `/api/v1/locations/${locationId}/${module}/settings`;
  const read = useAuthorizedRead<{ enabled: boolean; version: number }>(url), command = useConfigurationCommand(read.refresh);
  if (read.denied || (!read.loading && !read.data)) return null;
  const enabled = read.data?.enabled ?? false;
  return <div className="setup-row"><div><strong>{title}</strong><small>{note}</small>{(read.error || command.message) && <small role="status">{read.error || command.message}</small>}</div>
    <label className="setup-toggle"><input type="checkbox" aria-label={`Enable ${title}`} checked={enabled} disabled={read.loading || command.busy || command.uncertain || command.denied}
      onChange={event => { if (read.data) void command.save(url, { enabled: event.target.checked, expected_version: read.data.version }); }} /></label></div>;
}

/** Owner/partner: which optional modules this location uses. EBT and Lottery save as soon as they are switched. */
export function ModulesCard({ locationId }: { readonly locationId: string }) {
  const fuel = useAuthorizedRead<{ items: readonly unknown[] }>(`/api/v1/locations/${locationId}/fuel/grades`); // answers only for gas stations
  return <section className="module-card setup-card" aria-labelledby="available-modules-heading"><h2 id="available-modules-heading">Available modules</h2>
    <ModuleRow locationId={locationId} module="ebt" title="EBT" note="Payment/tender breakdown only; never additive sales." />
    <ModuleRow locationId={locationId} module="lottery" title="Lottery" note="Keep each Actual − Registered comparison separate." />
    {fuel.data && <div className="setup-actions"><a className="module-button module-button--secondary" href={`/settings?location=${locationId}#fuel-setup`}>Fuel setup</a></div>}
    <LastChanged locationId={locationId} box="modules" />
  </section>;
}

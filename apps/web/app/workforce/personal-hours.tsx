'use client';
import { useState } from 'react';
import { useAuthorizedRead } from '../use-authorized-read';
import type { PageResult } from '../module-client-utils';
import { WorkforceClient, type WorkforceCapabilities } from './workforce-client';

const personalCapabilities: WorkforceCapabilities = { canViewAssignments: false, canViewLocationRecords: false, canViewWeeklyManagement: false, canCreateManagerTime: false, canCreateManagerUnscheduled: false, canCorrectLocationRecords: false, canReviewUnscheduled: false, canCorrectUnscheduled: false, canManageEmployeeLocations: false, canManageRates: false, canManagePaydays: false, canDiscoverPeople: false, canDiscoverMemberships: false };

export function PersonalHours() {
  const read = useAuthorizedRead<PageResult>('/api/v1/me/employee-locations?limit=100');
  const [chosen, setChosen] = useState('');
  const relationships = read.data?.items ?? [], selected = relationships.find(item => item.id === chosen) ?? relationships[0];
  return <div className="module-stack">{read.loading && <p role="status">Loading your work locations…</p>}{read.error && <p role="alert">{read.error}</p>}
    {!selected && !read.loading && <section className="module-card"><h1>My Hours</h1><p>No retained work locations are available.</p></section>}
    {selected && <><label className="form-field">Personal work location<select value={String(selected.id)} onChange={event => setChosen(event.target.value)}>{relationships.map(item => <option key={String(item.id)} value={String(item.id)}>{String(item.location_name ?? 'Retained own location')} · {String(item.status)}</option>)}</select></label><WorkforceClient key={String(selected.id)} locationId={String(selected.location_id)} locationName={String(selected.location_name ?? 'Personal hours')} timezone={String(selected.timezone ?? 'UTC')} capabilities={personalCapabilities} personal /></>}
  </div>;
}

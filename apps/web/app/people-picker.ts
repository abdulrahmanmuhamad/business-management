/**
 * Choosing a person on Team pay and Team hours (post-#190 audit FIN-06). People are told apart by id, not by name:
 * two different people with the same name are two choices, and a person at two stores is one. When names repeat,
 * the label adds where each one works, and a number if that is still the same.
 */
export interface PersonRow { readonly person_id: string; readonly name: string; readonly location_name: string }
export interface PersonChoice { readonly id: string; readonly label: string }

export function personChoices(rows: readonly PersonRow[]): PersonChoice[] {
  const people = new Map<string, { name: string; places: Set<string> }>();
  for (const row of rows) {
    const found = people.get(row.person_id) ?? { name: row.name, places: new Set<string>() };
    found.places.add(row.location_name); people.set(row.person_id, found);
  }
  const named = new Map<string, string[]>();
  for (const [id, person] of people) named.set(person.name, [...(named.get(person.name) ?? []), id]);
  const labels = new Map<string, string>();
  for (const [name, ids] of named) {
    if (ids.length === 1) { labels.set(ids[0] ?? '', name); continue; }
    const withPlace = ids.map((id) => ({ id, label: `${name} · ${[...(people.get(id)?.places ?? [])].sort().join(', ')}` }));
    const count = new Map<string, number>();
    for (const item of withPlace) count.set(item.label, (count.get(item.label) ?? 0) + 1);
    const seen = new Map<string, number>();
    for (const item of [...withPlace].sort((a, b) => a.id.localeCompare(b.id))) {
      if ((count.get(item.label) ?? 0) === 1) { labels.set(item.id, item.label); continue; }
      const n = (seen.get(item.label) ?? 0) + 1; seen.set(item.label, n);
      labels.set(item.id, `${item.label} (${n})`);
    }
  }
  return [...labels].map(([id, label]) => ({ id, label })).sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

/** The label of each person, for rows (same as the picker). */
export const personLabels = (rows: readonly PersonRow[]) => new Map(personChoices(rows).map((item) => [item.id, item.label]));

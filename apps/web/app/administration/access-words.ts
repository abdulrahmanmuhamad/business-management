/** The plain words on People & access (owner, 22 Dec 2026). What each area and action really does is decided in the database (migration 281). */
export type AreaId = 'operations' | 'schedules' | 'pay' | 'cash' | 'reports' | 'team' | 'settings' | 'invite';
export type ChoiceId = 'see' | 'add' | 'fix' | 'cancel' | 'approve' | 'download' | 'setup';
export interface AreaWords { readonly name: string; readonly short: string; readonly can: string; readonly cannot: string }

export const areaGroups: readonly { readonly label: string; readonly areas: readonly AreaId[] }[] = [
  { label: 'Day to day', areas: ['operations', 'schedules'] },
  { label: 'Money', areas: ['pay', 'cash', 'reports'] },
  { label: 'Running the store', areas: ['team', 'settings', 'invite'] }
];
export const areaWords: Readonly<Record<AreaId, AreaWords>> = {
  operations: { name: 'Daily operations', short: 'Payouts, safe drops, fuel, lottery, EBT, POS and PNC',
    can: 'Work with the store’s daily entries, register reports and photos.', cannot: 'See what other people are paid. That needs Pay & payroll.' },
  schedules: { name: 'Schedules & hours', short: 'Build the schedule and approve hours',
    can: 'Build and publish the schedule, and approve hours and extra time.', cannot: 'See pay rates. That needs Pay & payroll.' },
  pay: { name: 'Pay & payroll', short: 'Pay rates, payments and advances',
    can: 'See and record private pay: rates, payments and advances.', cannot: 'Do more here than in Daily operations: a manager who can only see entries can only see pay.' },
  cash: { name: 'Cash & transfers', short: 'Weekend money, transfers and bank accounts',
    can: 'Count cash, record transfers, use bank accounts and see who owes whom.', cannot: 'Use the cash of a store they don’t run.' },
  reports: { name: 'Reports & profit', short: 'Reports, profit and margins',
    can: 'Open reports and see profit, margins and tax review.', cannot: 'Change the entries behind a report. Reports also need Daily operations.' },
  team: { name: 'Team & access', short: 'Who works at the store and what they can use',
    can: 'Add people to the store, change Employee and Manager roles, and choose access.', cannot: 'Change the owner, or give access they don’t have.' },
  settings: { name: 'Store settings', short: 'Store setup, connections and record keeping',
    can: 'Change store setup, connections to other systems and how long records are kept.', cannot: 'Change the settings of a store they don’t run.' },
  invite: { name: 'Invite people', short: 'Send invitations to join this store',
    can: 'Invite employees and managers to this store by email.', cannot: 'Invite a partner. Team & access must be on too.' }
};
const words: Readonly<Record<ChoiceId, readonly [string, string]>> = {
  see: ['See', 'Open and read everything in this area. Everything else needs this.'],
  add: ['Add', 'Enter new records, such as a payout or a safe drop.'],
  fix: ['Fix', 'Correct a saved record. The old version is always kept.'],
  cancel: ['Cancel', 'Cancel a record entered by mistake. It stays in the history.'],
  approve: ['Approve', 'Approve or accept what other people entered.'],
  download: ['Download', 'Save a copy as a file. A downloaded file can be shared outside the app.'],
  setup: ['Change setup', 'Change how this area works at the store, such as its rules and limits.']
};
const scheduleHelp: Partial<Record<ChoiceId, string>> = {
  add: 'Add shifts, templates and hours.', fix: 'Change shifts that are not published yet, and correct hours.', cancel: 'Take shifts off the schedule.',
  approve: 'Publish the schedule and approve hours and extra time.'
};
export const choiceName = (choice: ChoiceId): string => words[choice][0];
export const choiceHelp = (choice: ChoiceId, area: AreaId): string => (area === 'schedules' ? scheduleHelp[choice] : undefined) ?? words[choice][1];

/** "Full access", "View only", "Employee default" or "4 of 7". */
export function levelText(area: { readonly on: boolean; readonly available: boolean; readonly choices: readonly string[]; readonly chosen: readonly string[] }, role: string): string {
  if (!area.available) return 'Managers only';
  if (!area.on) return 'Off';
  if (area.choices.length === 0) return 'On';
  if (area.chosen.length === area.choices.length) return role === 'employee' ? 'Employee default' : 'Full access';
  return area.chosen.length === 1 ? 'View only' : `${area.chosen.length} of ${area.choices.length}`;
}

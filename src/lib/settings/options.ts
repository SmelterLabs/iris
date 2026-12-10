import type {
  GroupByDial,
  OrderByDial,
  OrderDirection,
  ProjectOrderMode,
  SessionDensity,
} from '../types';

export interface SettingOption<T extends string> {
  value: T;
  label: string;
}

/** Builds an option list from a record so a new union member cannot be forgotten. */
function optionsFrom<T extends string>(labels: Record<T, string>): SettingOption<T>[] {
  return (Object.keys(labels) as T[]).map((value) => ({ value, label: labels[value] }));
}

export const GROUP_BY_OPTIONS = optionsFrom<GroupByDial>({
  project: 'Project',
  agent: 'Agent',
  updated: 'Date',
  status: 'Status',
  none: 'Flat list',
});

export const ORDER_BY_OPTIONS = optionsFrom<OrderByDial>({
  updated: 'Last updated',
  created: 'Created',
  status: 'Status',
  agent: 'Agent',
  project: 'Project',
  title: 'Title',
});

export const ORDER_DIRECTION_OPTIONS = optionsFrom<OrderDirection>({
  desc: 'Descending',
  asc: 'Ascending',
});

export const PROJECT_ORDER_MODE_OPTIONS = optionsFrom<ProjectOrderMode>({
  manual: 'Manual',
  recent: 'Most recent first',
});

export const DENSITY_OPTIONS = optionsFrom<SessionDensity>({
  comfortable: 'Comfortable',
  compact: 'Compact',
});

/** `unstamped` and empty build stamps are shown as "Not available". */
export function formatBuildStamp(value: string | null | undefined): string {
  const trimmed = (value ?? '').trim();
  if (!trimmed || trimmed === 'unstamped') return 'Not available';
  return trimmed;
}

/** Short form of a commit id for display; other values pass through `formatBuildStamp`. */
export function formatBuildCommit(value: string | null | undefined): string {
  const shown = formatBuildStamp(value);
  return /^[0-9a-f]{13,}$/i.test(shown) ? shown.slice(0, 12) : shown;
}

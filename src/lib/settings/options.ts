import { groupsOrderedByName } from '../sessions';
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

/**
 * Names of the session list's view choices. The sidebar's view menu and Settings → Sidebar
 * both take them, and the options below, from here, so they always use the same words.
 */
export const VIEW_LABELS = {
  grouping: 'Grouping',
  ordering: 'Ordering',
  order: 'Order',
  reverseOrder: 'Reverse order',
  projectOrder: 'Project order',
} as const;

export const GROUP_BY_OPTIONS = optionsFrom<GroupByDial>({
  updated: 'Updated',
  project: 'Project',
  status: 'Status',
  agent: 'Agent',
  none: 'None',
});

export const ORDER_BY_OPTIONS = optionsFrom<OrderByDial>({
  updated: 'Updated',
  created: 'Created',
  status: 'Status',
  title: 'Name',
  project: 'Project',
  agent: 'Agent',
});

/** The choices of "Reverse order"; the saved value is the direction. */
export const REVERSE_ORDER_OPTIONS = optionsFrom<OrderDirection>({
  desc: 'Off',
  asc: 'On',
});

/**
 * Plain-language direction choices for Settings → Sidebar → Order, matching what
 * `compareSessions` does for each `orderBy`.
 */
export function orderDirectionOptions(orderBy: OrderByDial): SettingOption<OrderDirection>[] {
  if (orderBy === 'title' || orderBy === 'project' || orderBy === 'agent') {
    return [
      { value: 'asc', label: 'A to Z' },
      { value: 'desc', label: 'Z to A' },
    ];
  }
  if (orderBy === 'status') {
    return [
      { value: 'desc', label: 'Urgent first' },
      { value: 'asc', label: 'Least urgent' },
    ];
  }
  return [
    { value: 'desc', label: 'Newest first' },
    { value: 'asc', label: 'Oldest first' },
  ];
}

/** The automatic project order lists projects by name while the ordering names the groups. */
export function projectOrderModeOptions(orderBy: OrderByDial): SettingOption<ProjectOrderMode>[] {
  return optionsFrom<ProjectOrderMode>({
    manual: 'As I arranged them',
    recent: groupsOrderedByName('project', orderBy) ? 'By name' : 'Most recent first',
  });
}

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

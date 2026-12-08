/**
 * Pure logic shared by the header account pill and the "Accounts" settings section.
 * No Svelte, DOM or IPC here.
 */
import type {
  AccountSwitcherConfig,
  HostHealthStatus,
  SwitchAccountsRequest,
  SwitcherAccount,
  SwitcherConfigIssue,
  SwitcherStatus,
} from './types';

export interface AccountSelection {
  codex: string;
  claude: string;
}

/** Display name of an account key; the key itself when the account is not in the list. */
export function accountLabel(
  accounts: readonly SwitcherAccount[],
  key: string | null | undefined,
): string {
  if (!key) return '—';
  return accounts.find((account) => account.key === key)?.label ?? key;
}

/** The selection the switcher currently has active, falling back to the first known account. */
export function currentSelection(status: SwitcherStatus | null): AccountSelection {
  return {
    codex: status?.codex.selected ?? status?.codex.accounts[0]?.key ?? '',
    claude: status?.claude.selected ?? status?.claude.accounts[0]?.key ?? '',
  };
}

/** Only the providers whose chosen account differs from the active one. */
export function buildSwitchRequest(
  status: SwitcherStatus | null,
  selection: AccountSelection,
): SwitchAccountsRequest {
  const request: SwitchAccountsRequest = {};
  if (!status?.configured) return request;
  if (selection.codex && selection.codex !== (status.codex.selected ?? '')) {
    request.codex = selection.codex;
  }
  if (selection.claude && selection.claude !== (status.claude.selected ?? '')) {
    request.claude = selection.claude;
  }
  return request;
}

export function hasSwitchChanges(
  status: SwitcherStatus | null,
  selection: AccountSelection,
): boolean {
  return Object.keys(buildSwitchRequest(status, selection)).length > 0;
}

export function hasSwitcherWarnings(status: SwitcherStatus | null): boolean {
  return Boolean(
    status &&
      (status.inProgress || status.codex.warnings.length > 0 || status.claude.warnings.length > 0),
  );
}

const FINISHED_STATES = ['complete', 'failed', 'error', 'cancelled'];

export type SwitchProgress =
  | { phase: 'working' }
  /** The switch finished but its gateway is not answering yet. */
  | { phase: 'reconnecting' }
  | { phase: 'complete'; message: string }
  | { phase: 'failed'; message: string };

/**
 * Where a started switch stands, from the switcher's status and the hosts' health.
 * A completed switch only counts as done once its gateway is back online, because switching
 * can restart the gateway.
 */
export function switchProgress(
  status: SwitcherStatus,
  health: readonly HostHealthStatus[],
  targetHostId: string | null,
): SwitchProgress {
  const state = status.lastOperation?.state ?? '';
  if (status.inProgress || !FINISHED_STATES.includes(state)) return { phase: 'working' };
  if (state !== 'complete') {
    return {
      phase: 'failed',
      message: status.lastOperation?.message ?? `Switch ended with state: ${state}`,
    };
  }
  const online = targetHostId
    ? health.some((host) => host.hostId === targetHostId && host.online)
    : health.some((host) => host.online);
  if (!online) return { phase: 'reconnecting' };
  return {
    phase: 'complete',
    message: status.lastOperation?.message ?? 'Account switch complete and gateway reconnected.',
  };
}

/** A blank configuration for a switcher that has never been set up. */
export function emptySwitcherConfig(): AccountSwitcherConfig {
  return { enabled: false, pythonPath: '', dashboardDir: '', hostId: null };
}

export function sameSwitcherConfig(a: AccountSwitcherConfig, b: AccountSwitcherConfig): boolean {
  return (
    a.enabled === b.enabled &&
    a.pythonPath.trim() === b.pythonPath.trim() &&
    a.dashboardDir.trim() === b.dashboardDir.trim() &&
    (a.hostId ?? '').trim() === (b.hostId ?? '').trim()
  );
}

/** First message per field, for showing next to the field it belongs to. */
export function issuesByField(
  issues: readonly SwitcherConfigIssue[],
): Partial<Record<SwitcherConfigIssue['field'], string>> {
  const out: Partial<Record<SwitcherConfigIssue['field'], string>> = {};
  for (const issue of issues) {
    if (!(issue.field in out)) out[issue.field] = issue.message;
  }
  return out;
}

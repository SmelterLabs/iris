/**
 * Pure logic for the "Models & providers" settings section: merges the gateway's model catalog
 * with the optional bridge plugin's sign-in facts into one row per provider, and decides which
 * sign-in action Iris can honestly offer for each. No Svelte, DOM or IPC here.
 */
import type {
  AgentConfig,
  DeviceLoginStatus,
  ModelOptionsResponse,
  ModelProviderOption,
  ProviderAuthRow,
  ProviderAuthSnapshot,
} from '../types';

export type ProviderAuthState = 'signed_in' | 'signed_out' | 'expired' | 'error' | 'unknown';

export const PROVIDER_STATE_LABELS: Record<ProviderAuthState, string> = {
  signed_in: 'Signed in',
  signed_out: 'Not signed in',
  expired: 'Expired',
  error: 'Error',
  unknown: 'Unknown',
};

export interface ProviderView {
  id: string;
  name: string;
  state: ProviderAuthState;
  /** Where the credential comes from (account label, variable name). Never a secret. */
  hint: string | null;
  /** Error or setup note to show under the row. */
  detail: string | null;
  /** "expires in 3 days" for a credential that will not renew itself; otherwise null. */
  expiry: string | null;
  modelCount: number;
  /** Ids of the models the provider lists; they pick the logo of a provider Iris has no rule for. */
  models: string[];
  isCurrent: boolean;
  /** A custom endpoint the user defined in Hermes; it has no sign-in of its own. */
  isUserDefined: boolean;
  /** Iris can start a device-code sign-in and show the code. */
  canDeviceLogin: boolean;
  /** Iris can send an API key to the gateway for storage. */
  canSetApiKey: boolean;
  /** Environment variable that holds the API key on the gateway host. */
  keyEnv: string | null;
  /** Command to run on the gateway host; the fallback when Iris cannot sign in itself. */
  command: string | null;
  docsUrl: string | null;
  /** One sentence saying what Iris can and cannot do for this provider. */
  capabilityNote: string;
}

export interface ProviderViewContext {
  /** Hermes profile the list was read for; null for the host's root profile. */
  profile: string | null;
  /** Current time in epoch milliseconds, for expiry checks. */
  now: number;
}

const STATE_ORDER: Record<ProviderAuthState, number> = {
  error: 0,
  expired: 1,
  signed_in: 2,
  unknown: 3,
  signed_out: 4,
};

/** Epoch milliseconds for an ISO string or an epoch number (seconds or milliseconds). */
export function parseExpiry(value: string | number | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e11 ? value * 1000 : value;
  }
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? null : parsed;
}

function modelCount(option: ModelProviderOption | undefined): number {
  if (!option) return 0;
  const listed = option.models.length > 0 ? option.models.length : option.featuredModels.length;
  return Math.max(option.totalModels ?? 0, listed);
}

/** `hermes ...` pinned to a named profile, as Hermes prints its own guidance. */
function hermesCommand(profile: string | null, rest: string): string {
  const name = (profile ?? '').trim();
  return name ? `hermes -p ${name} ${rest}` : `hermes ${rest}`;
}

/** The sign-in command when the gateway did not supply one. */
export function fallbackCommand(
  slug: string,
  authType: string | null | undefined,
  isUserDefined: boolean,
  profile: string | null,
): string {
  if (isUserDefined) return hermesCommand(profile, 'model');
  const type = (authType ?? '').trim();
  if (type === 'api_key') return hermesCommand(profile, `auth add ${slug} --type api-key`);
  if (type.startsWith('oauth')) return hermesCommand(profile, `auth add ${slug} --type oauth`);
  return hermesCommand(profile, 'model');
}

function resolveState(
  option: ModelProviderOption | undefined,
  row: ProviderAuthRow | undefined,
  now: number,
): ProviderAuthState {
  const connected = option ? option.authenticated === true || option.isUserDefined : false;
  if (row) {
    const expiry = parseExpiry(row.expiresAt);
    const lapsed = expiry !== null && expiry <= now && row.hasRefreshToken !== true;
    if (row.loggedIn === true) return lapsed ? 'expired' : 'signed_in';
    if (row.loggedIn === false) {
      // The catalog can still be served by a credential the account card does not describe.
      if (connected) return 'signed_in';
      if (row.error) return 'error';
      return lapsed ? 'expired' : 'signed_out';
    }
  }
  if (!option) return 'unknown';
  if (connected) return 'signed_in';
  if (option.authenticated === false) return 'signed_out';
  return 'unknown';
}

function capabilityNote(view: {
  canDeviceLogin: boolean;
  canSetApiKey: boolean;
  keyEnv: string | null;
  isUserDefined: boolean;
  bridgeAvailable: boolean;
  hasRow: boolean;
}): string {
  if (view.isUserDefined) {
    return 'A custom endpoint defined in Hermes. Iris shows whether it is connected; change it with Hermes on the gateway host.';
  }
  if (view.canDeviceLogin && view.canSetApiKey) {
    return 'Sign in here with a one-time code, or send an API key to the gateway.';
  }
  if (view.canDeviceLogin) {
    return 'Sign in here: Iris shows a one-time code and opens the provider page in your browser.';
  }
  if (view.canSetApiKey) {
    return `Send an API key from here. The gateway stores it in its Hermes environment file${view.keyEnv ? ` as ${view.keyEnv}` : ''}; Iris does not keep it.`;
  }
  if (!view.bridgeAvailable) {
    return 'Status only. This gateway does not have the iris-gateway-bridge plugin, so sign-in has to be run in a terminal on the gateway host.';
  }
  if (!view.hasRow) {
    return 'Status only. The gateway reports no sign-in method for this provider; configure it with Hermes on the gateway host.';
  }
  return 'Status only. Hermes allows this sign-in only from a terminal on the gateway host, so Iris shows the command to run there.';
}

/**
 * One row per provider: every provider of the model catalog, plus sign-in account cards the
 * catalog does not list. Sorted with problems first, then signed in, then the rest.
 */
export function buildProviderViews(
  options: ModelOptionsResponse | null,
  auth: ProviderAuthSnapshot | null,
  ctx: ProviderViewContext,
): ProviderView[] {
  const bridgeAvailable = auth?.bridgeAvailable === true;
  const rows = new Map<string, ProviderAuthRow>();
  for (const row of auth?.providers ?? []) rows.set(row.id.toLowerCase(), row);

  const views: ProviderView[] = [];
  const seen = new Set<string>();

  const push = (option: ModelProviderOption | undefined, row: ProviderAuthRow | undefined) => {
    const id = (option?.slug ?? row?.id ?? '').trim();
    if (!id || seen.has(id.toLowerCase())) return;
    seen.add(id.toLowerCase());
    const isUserDefined = option?.isUserDefined === true;
    const state = resolveState(option, row, ctx.now);
    const keyEnv = row?.keyEnv ?? option?.keyEnv ?? null;
    const canDeviceLogin = !isUserDefined && row?.canDeviceLogin === true;
    const canSetApiKey = !isUserDefined && row?.canSetApiKey === true;
    views.push({
      id,
      name: option?.name || row?.name || id,
      state,
      hint: row?.sourceLabel ?? null,
      detail:
        row?.error ?? (state === 'signed_in' ? null : (option?.warning?.trim() || null)),
      expiry:
        row && row.loggedIn === true && row.hasRefreshToken !== true
          ? describeExpiry(row.expiresAt, ctx.now)
          : null,
      modelCount: modelCount(option),
      models: option
        ? option.models.length > 0
          ? option.models
          : option.featuredModels
        : [],
      isCurrent: option?.isCurrent === true,
      isUserDefined,
      canDeviceLogin,
      canSetApiKey,
      keyEnv,
      command:
        row?.cliCommand ??
        fallbackCommand(id, row?.authType ?? option?.authType, isUserDefined, ctx.profile),
      docsUrl: row?.docsUrl ?? null,
      capabilityNote: capabilityNote({
        canDeviceLogin,
        canSetApiKey,
        keyEnv,
        isUserDefined,
        bridgeAvailable,
        hasRow: row !== undefined,
      }),
    });
  };

  for (const option of options?.providers ?? []) {
    push(option, rows.get(option.slug.toLowerCase()));
  }
  for (const row of auth?.providers ?? []) {
    if (row.accountCard) push(undefined, row);
  }

  return views
    .map((view, index) => ({ view, index }))
    .sort((a, b) => {
      const byState = STATE_ORDER[a.view.state] - STATE_ORDER[b.view.state];
      if (byState !== 0) return byState;
      if (a.view.isCurrent !== b.view.isCurrent) return a.view.isCurrent ? -1 : 1;
      return a.index - b.index;
    })
    .map((entry) => entry.view);
}

export interface ProviderSummary {
  total: number;
  signedIn: number;
  /** Expired or failing sign-ins. */
  attention: number;
}

export function summarizeProviders(views: readonly ProviderView[]): ProviderSummary {
  return {
    total: views.length,
    signedIn: views.filter((v) => v.state === 'signed_in').length,
    attention: views.filter((v) => v.state === 'expired' || v.state === 'error').length,
  };
}

/** Providers shown without expanding the "not signed in" list. */
export function isProminent(view: ProviderView): boolean {
  return view.state !== 'signed_out' || view.isCurrent;
}

/**
 * The agent whose gateway profile represents a host by default: its root profile when one is
 * configured, otherwise the first agent on the host.
 */
export function defaultAgentForHost(
  agents: readonly AgentConfig[],
  hostId: string,
): AgentConfig | null {
  const onHost = agents.filter((agent) => agent.hostId === hostId);
  return onHost.find((agent) => !(agent.profile ?? '').trim()) ?? onHost[0] ?? null;
}

/** A device-code sign-in that will not change any more. */
export function isLoginFinished(status: DeviceLoginStatus['status']): boolean {
  return status !== 'pending';
}

export function loginStatusMessage(status: DeviceLoginStatus): string {
  switch (status.status) {
    case 'pending':
      return 'Waiting for you to approve the sign-in in your browser…';
    case 'approved':
      return status.accountEmail
        ? `Signed in as ${status.accountEmail}.`
        : 'Sign-in approved. The gateway saved the new login.';
    case 'denied':
      return status.errorMessage ?? 'The sign-in was denied.';
    case 'expired':
      return status.errorMessage ?? 'The code expired before it was approved. Start again.';
    case 'cancelled':
      return 'Sign-in cancelled.';
    default:
      return status.errorMessage ?? 'The sign-in failed.';
  }
}

/** "expires in 3 days", "expired 2 hours ago", or null when there is no expiry. */
export function describeExpiry(
  value: string | number | null | undefined,
  now: number,
): string | null {
  const at = parseExpiry(value);
  if (at === null) return null;
  const diff = at - now;
  const abs = Math.abs(diff);
  const units: [number, string][] = [
    [86_400_000, 'day'],
    [3_600_000, 'hour'],
    [60_000, 'minute'],
  ];
  const [size, name] = units.find(([unit]) => abs >= unit) ?? [60_000, 'minute'];
  const count = Math.max(1, Math.round(abs / size));
  const span = `${count} ${name}${count === 1 ? '' : 's'}`;
  return diff >= 0 ? `expires in ${span}` : `expired ${span} ago`;
}

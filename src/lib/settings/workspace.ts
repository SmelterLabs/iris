/**
 * Pure logic for the "Hosts & gateways" and "Agents & projects" settings sections:
 * form validation, reference checks before a removal, and how results are worded.
 * No Svelte, DOM or IPC here. The Rust commands repeat every validation and are authoritative;
 * these checks exist so an error shows next to its field before a round trip.
 */
import { normalizePathKey, trimEndSlashes } from '../sessions';
import { BRIDGE_SUCCESS_NOTICE_SECS } from '../statusBar';
import type {
  AgentConfig,
  BridgePluginState,
  BridgeUpdateJobState,
  HostHealthStatus,
  ProjectConfig,
  SessionConnectionMode,
  SessionLinkStatus,
} from '../types';

// --- Types shared with the Rust commands --------------------------------------------------

/** A host as the settings UI sees it. The access token itself is never part of this. */
export interface HostView {
  id: string;
  name: string;
  baseUrl: string;
  hermesHome: string | null;
  gatewayRestartCommand: string | null;
  gatewayRestartTimeoutSecs: number | null;
  /** How conversations of this host's agents are run. */
  sessionConnection: SessionConnectionMode;
  isLocal: boolean;
  tokenSet: boolean;
  /** Set when the token comes from an environment variable and cannot be edited in Iris. */
  tokenEnvVar: string | null;
  tokenError: string | null;
}

export interface WorkspaceSnapshot {
  hosts: HostView[];
  agents: AgentConfig[];
  projects: ProjectConfig[];
}

export interface HostInput {
  name: string;
  baseUrl: string;
  hermesHome: string | null;
  gatewayRestartCommand: string | null;
  gatewayRestartTimeoutSecs: number | null;
  sessionConnection: SessionConnectionMode;
}

export interface AgentInput {
  name: string;
  color: string;
  hostId: string;
  profile: string | null;
  defaultProject: string | null;
}

export interface ProjectInput {
  name: string;
  path: string;
  /** The agent new sessions in this project start on; null leaves the choice to Iris. */
  defaultAgentId?: string | null;
}

export type ConnectionOutcome =
  | 'invalid_url'
  | 'unreachable'
  | 'not_a_gateway'
  | 'token_rejected'
  | 'token_required'
  | 'degraded'
  | 'healthy'
  | 'native_ready'
  | 'hermes_not_found'
  | 'gateway_not_running'
  | 'native_unsupported_use_http'
  | 'refused';

export interface ConnectionTestResult {
  outcome: ConnectionOutcome;
  message: string;
  latencyMs: number | null;
  version: string | null;
  status: string | null;
  tokenChecked: boolean;
  /** Transport mode that was actually tested (`native` or `http`). */
  transportMode?: 'native' | 'http';
  /** Served named profiles reported by the gateway, when available. */
  profiles?: string[];
  /** Whether the optional `iris-gateway-bridge` plugin answered on this gateway, when probed. */
  bridgeInstalled?: boolean | null;
  /** Installed `iris-gateway-bridge` plugin version reported by the gateway, when available. */
  bridgeVersion?: string | null;
}

export interface ProfileSuggestions {
  profiles: string[];
  source: 'local' | 'gateway' | 'none';
}

/** Messages keyed by form field name. An empty object means the form is valid. */
export type FieldErrors = Record<string, string>;

export type Tone = 'ok' | 'warn' | 'err' | 'dim';

export const MIN_RESTART_TIMEOUT_SECS = 30;
export const MAX_RESTART_TIMEOUT_SECS = 3600;
export const DEFAULT_RESTART_TIMEOUT_SECS = 300;
const MAX_NAME_CHARS = 60;
const MAX_PROFILE_CHARS = 64;

// --- Errors from commands -----------------------------------------------------------------

export interface CommandFailure {
  message: string;
  fields: FieldErrors;
}

/** Turn whatever a settings command rejected with into a message plus per-field messages. */
export function parseCommandError(err: unknown): CommandFailure {
  if (err && typeof err === 'object') {
    const obj = err as { message?: unknown; fields?: unknown };
    const fields: FieldErrors = {};
    if (Array.isArray(obj.fields)) {
      for (const item of obj.fields) {
        const f = item as { field?: unknown; message?: unknown };
        if (typeof f?.field === 'string' && typeof f?.message === 'string' && !(f.field in fields)) {
          fields[f.field] = f.message;
        }
      }
    }
    if (typeof obj.message === 'string' && obj.message.trim()) {
      return { message: obj.message, fields };
    }
  }
  if (typeof err === 'string' && err.trim()) return { message: err, fields: {} };
  return { message: 'The change could not be saved.', fields: {} };
}

// --- Addresses ----------------------------------------------------------------------------

function parseHttpUrl(raw: string): URL | null {
  try {
    const url = new URL(raw.trim());
    return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
  } catch {
    return null;
  }
}

/** True when the address is a loopback address, so the gateway runs on this computer. */
export function isLocalBaseUrl(raw: string): boolean {
  const url = parseHttpUrl(raw);
  if (!url) return false;
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/** Error message for a gateway address, or null when it is usable. */
export function validateBaseUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return 'Enter the gateway address, for example http://127.0.0.1:8642.';
  const url = parseHttpUrl(trimmed);
  if (!url) return 'Enter a full address that starts with http:// or https://.';
  if (!url.hostname) return 'The address is missing a host name.';
  if (url.username || url.password) {
    return 'Do not put a user name or password in the address. Use the gateway key instead.';
  }
  if (url.search || url.hash) return 'The address cannot contain a query string or fragment.';
  return null;
}

/** True when a non-loopback address is paired with Remote Native HTTPS mode. */
export function isRemoteNativeMode(
  baseUrl: string,
  sessionConnection: SessionConnectionMode | undefined,
): boolean {
  return sessionConnection === 'native' && !isLocalBaseUrl(baseUrl);
}

/**
 * Inline HTTPS error when Remote Native mode is chosen with a plain `http://` non-loopback address.
 * Returns null when the URL is empty, invalid (handled by `validateBaseUrl`), local, or `https://`.
 */
export function remoteNativeHttpsError(
  rawUrl: string,
  sessionConnection: SessionConnectionMode | undefined,
): string | null {
  if (sessionConnection !== 'native') return null;
  const url = parseHttpUrl(rawUrl);
  if (!url || isLocalBaseUrl(rawUrl)) return null;
  if (url.protocol !== 'https:') {
    return 'Remote native gateway connections require an https:// address. Use HTTPS or switch to HTTP API — older mode (:8642).';
  }
  return null;
}

/**
 * Warning (not an error) for an address that would send the gateway key unencrypted over a
 * network. Loopback addresses are fine over plain http.
 */
export function baseUrlWarning(raw: string): string | null {
  const url = parseHttpUrl(raw);
  if (!url || url.protocol !== 'http:' || isLocalBaseUrl(raw)) return null;
  return 'This address uses plain http, so the gateway key and your chats travel unencrypted. Use https, or only use it on a network you trust.';
}

function trimmedBaseUrl(raw: string): string {
  return trimEndSlashes(raw.trim()).toLowerCase();
}

/**
 * Whether two addresses are one and the same, so that a token saved for one is good for the
 * other. Letter case, a default port and a trailing slash make no difference.
 */
export function isSameAddress(a: string, b: string): boolean {
  const canonical = (raw: string) => trimEndSlashes(parseHttpUrl(raw)?.href ?? raw.trim());
  return canonical(a) === canonical(b);
}

// --- Hosts --------------------------------------------------------------------------------

export interface HostForm {
  name: string;
  baseUrl: string;
  hermesHome: string;
  gatewayRestartCommand: string;
  /** Kept as text so an empty field means "use the default". */
  gatewayRestartTimeoutSecs: string;
  sessionConnection: SessionConnectionMode;
}

export function emptyHostForm(): HostForm {
  return {
    name: '',
    baseUrl: '',
    hermesHome: '',
    gatewayRestartCommand: '',
    gatewayRestartTimeoutSecs: '',
    sessionConnection: 'auto',
  };
}

export function hostFormFrom(host: HostView): HostForm {
  return {
    name: host.name,
    baseUrl: host.baseUrl,
    hermesHome: host.hermesHome ?? '',
    gatewayRestartCommand: host.gatewayRestartCommand ?? '',
    gatewayRestartTimeoutSecs:
      host.gatewayRestartTimeoutSecs == null ? '' : String(host.gatewayRestartTimeoutSecs),
    sessionConnection:
      host.sessionConnection === 'api'
        ? 'api'
        : host.sessionConnection === 'native'
          ? 'native'
          : 'auto',
  };
}

/**
 * How one host's conversations are run right now, for its card in Settings. Shown for local
 * hosts and remote hosts opted into Native gateway connection (HTTPS); null when a host has no
 * agents or is a remote legacy HTTP API host.
 */
export function describeHostSessionLink(
  host: Pick<HostView, 'id' | 'isLocal' | 'sessionConnection'>,
  agents: readonly Pick<AgentConfig, 'id' | 'hostId'>[],
  links: readonly SessionLinkStatus[],
): { text: string; detail: string | null; tone: Tone; contractWarning: string | null } | null {
  const isRemoteNative = !host.isLocal && host.sessionConnection === 'native';
  if (!host.isLocal && !isRemoteNative) return null;
  const ids = new Set(agents.filter((a) => a.hostId === host.id).map((a) => a.id));
  const own = links.filter((link) => ids.has(link.agentId));
  if (own.length === 0) return null;
  const contractWarning = own.find((link) => link.contractWarning)?.contractWarning ?? null;
  if (host.sessionConnection === 'api' || own.every((link) => link.state === 'off')) {
    return { text: 'Connection: HTTP API (older mode)', detail: null, tone: 'dim', contractWarning: null };
  }
  const refused = own.find((link) => link.state === 'refused' || link.refused);
  if (refused) {
    return {
      text: 'Native connection: refused by gateway',
      detail: refused.detail,
      tone: 'err',
      contractWarning,
    };
  }
  const unavailable = own.find((link) => link.state === 'unavailable');
  if (unavailable) {
    const switchHint = isRemoteNative
      ? 'Enable webapp.enabled: true on the remote Hermes gateway, or switch this gateway to HTTP API — older mode (:8642) in Edit.'
      : 'Switch this gateway to HTTP API — older mode (:8642) in Edit → Advanced if the gateway does not support native ticket connections.';
    return {
      text: 'Native connection: unavailable',
      detail: unavailable.detail ? `${unavailable.detail} ${switchHint}` : switchHint,
      tone: 'warn',
      contractWarning,
    };
  }
  const shared = `1 shared connection for ${countLabel(ids.size, 'agent')}`;
  if (own.some((link) => link.state === 'connected')) {
    return {
      text: `Native connection: connected (${shared})`,
      detail: null,
      tone: 'ok',
      contractWarning,
    };
  }
  if (own.some((link) => link.state === 'connecting')) {
    return {
      text: `Native connection: connecting… (${shared})`,
      detail: null,
      tone: 'dim',
      contractWarning,
    };
  }
  return {
    text: `Native connection: ready (${shared})`,
    detail: null,
    tone: 'dim',
    contractWarning,
  };
}

/**
 * The Hermes home, restart command, restart timeout and the way conversations are run only
 * mean something for a gateway on this computer. They are also shown when already filled in,
 * so they can always be seen and cleared.
 */
export function showsLocalHostFields(form: HostForm): boolean {
  return (
    isLocalBaseUrl(form.baseUrl) ||
    Boolean(
      form.hermesHome.trim() ||
        form.gatewayRestartCommand.trim() ||
        form.gatewayRestartTimeoutSecs.trim() ||
        form.sessionConnection === 'api',
    )
  );
}

function validateName(raw: string): string | null {
  const name = raw.trim();
  if (!name) return 'Enter a name.';
  if ([...name].length > MAX_NAME_CHARS) return `Use a name of at most ${MAX_NAME_CHARS} characters.`;
  return null;
}

function parseTimeout(raw: string): { value: number | null; error: string | null } {
  const text = raw.trim();
  if (!text) return { value: null, error: null };
  const value = Number(text);
  if (
    !/^\d+$/.test(text) ||
    value < MIN_RESTART_TIMEOUT_SECS ||
    value > MAX_RESTART_TIMEOUT_SECS
  ) {
    return {
      value: null,
      error: `Enter a time between ${MIN_RESTART_TIMEOUT_SECS} and ${MAX_RESTART_TIMEOUT_SECS} seconds, or leave it empty for the default.`,
    };
  }
  return { value, error: null };
}

export function validateHostForm(
  form: HostForm,
  hosts: readonly Pick<HostView, 'id' | 'name' | 'baseUrl'>[],
  editingId: string | null,
): FieldErrors {
  const errors: FieldErrors = {};
  const others = hosts.filter((h) => h.id !== editingId);

  const nameError = validateName(form.name);
  if (nameError) errors.name = nameError;
  else if (others.some((h) => h.name.trim().toLowerCase() === form.name.trim().toLowerCase())) {
    errors.name = 'Another gateway already uses this name.';
  }

  const urlError =
    validateBaseUrl(form.baseUrl) ?? remoteNativeHttpsError(form.baseUrl, form.sessionConnection);
  if (urlError) errors.baseUrl = urlError;
  else if (others.some((h) => trimmedBaseUrl(h.baseUrl) === trimmedBaseUrl(form.baseUrl))) {
    errors.baseUrl = 'Another gateway already uses this address.';
  }

  const timeout = parseTimeout(form.gatewayRestartTimeoutSecs);
  if (timeout.error) errors.gatewayRestartTimeoutSecs = timeout.error;
  return errors;
}

function orNull(raw: string): string | null {
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

export function toHostInput(form: HostForm): HostInput {
  return {
    name: form.name.trim(),
    baseUrl: form.baseUrl.trim(),
    hermesHome: orNull(form.hermesHome),
    gatewayRestartCommand: orNull(form.gatewayRestartCommand),
    gatewayRestartTimeoutSecs: parseTimeout(form.gatewayRestartTimeoutSecs).value,
    sessionConnection:
      form.sessionConnection === 'api'
        ? 'api'
        : form.sessionConnection === 'native'
          ? 'native'
          : 'auto',
  };
}

export function agentsOnHost(agents: readonly AgentConfig[], hostId: string): AgentConfig[] {
  return agents.filter((a) => a.hostId === hostId);
}

function profileKey(profile: string | null | undefined): string {
  return profile?.trim() ?? '';
}

/**
 * Why the agents of `fromHostId` cannot simply be moved to `toHostId`: an agent there already
 * uses the same profile. Null when the move is fine.
 */
export function reassignConflict(
  agents: readonly AgentConfig[],
  fromHostId: string,
  toHostId: string,
): string | null {
  for (const moving of agentsOnHost(agents, fromHostId)) {
    const clash = agents.find(
      (a) => a.hostId === toHostId && profileKey(a.profile) === profileKey(moving.profile),
    );
    if (clash) {
      return `Agent "${moving.name}" would use the same profile there as agent "${clash.name}". Change or remove one of them first.`;
    }
  }
  return null;
}

/** One-line live status for a host row. */
export function describeHostHealth(health: HostHealthStatus | undefined): {
  tone: Tone;
  label: string;
  detail: string;
} {
  if (!health) return { tone: 'dim', label: 'Checking…', detail: '' };
  if (!health.online) {
    const why = health.error ? ` (${health.error})` : '';
    return {
      tone: 'err',
      label: 'Offline',
      detail: `No answer. Check the address, and that Hermes is running on that computer.${why}`,
    };
  }
  const version = health.version ? `v${health.version}` : '';
  const facts = [`${health.latencyMs} ms`, version].filter(Boolean).join(' · ');
  if (health.status === 'auth_error') {
    return { tone: 'warn', label: 'Gateway key rejected', detail: facts };
  }
  if (health.status === 'ok') return { tone: 'ok', label: 'Online', detail: facts };
  return {
    tone: 'warn',
    label: `Online, ${health.status}`,
    detail: [facts, health.error ?? ''].filter(Boolean).join(' · '),
  };
}

export interface HostBridgePluginView {
  state: BridgePluginState;
  tone: Tone;
  text: string;
  detail: string | null;
  selfUpdateSupported: boolean;
  selfUpdateReason: string | null;
  updateState: BridgeUpdateJobState | null;
  bundledAvailable: boolean;
}

export interface HostBridgeUpdateView {
  status: string;
  tone: Tone;
  title: string;
  detail: string | null;
  active: boolean;
  canInterrupt: boolean;
  canCancel: boolean;
}

export const ACTIVE_BRIDGE_UPDATE_STATUSES = new Set([
  'queued',
  'downloading',
  'staging',
  'restarting',
  'waiting_for_idle',
  'verifying',
  'restoring',
]);

export const MANUAL_BRIDGE_UPDATE_STEPS: readonly string[] = [
  'Download or copy the latest plugins/iris-gateway-bridge/ files onto that gateway host.',
  'Replace the files in ~/.hermes/plugins/iris-gateway-bridge/ (and each named profile that uses the plugin).',
  'Restart the gateway on that host (for example: hermes gateway restart).',
];

/** Plain-English summary of what installing `iris-gateway-bridge` unlocks. */
export const BRIDGE_PLUGIN_INSTALL_SUMMARY =
  'Optional for chat; recommended for full operations. Unlocks local and remote folder metadata, account pools, gateway-wide approvals, and sub-agent continuation.';

export const OFFICIAL_BRIDGE_RELEASE_URL_BASE =
  'https://github.com/SmelterLabs/iris/releases/latest/download';

/** Verified shell command to install `iris-gateway-bridge` on a remote gateway host. */
export const REMOTE_BRIDGE_INSTALL_COMMAND = [
  'tmp=$(mktemp -d) && \\',
  `curl -fsSL ${OFFICIAL_BRIDGE_RELEASE_URL_BASE}/iris-gateway-bridge.tar.gz -o "$tmp/iris-gateway-bridge.tar.gz" && \\`,
  `curl -fsSL ${OFFICIAL_BRIDGE_RELEASE_URL_BASE}/iris-gateway-bridge.tar.gz.sha256 -o "$tmp/iris-gateway-bridge.tar.gz.sha256" && \\`,
  '(cd "$tmp" && (sha256sum -c iris-gateway-bridge.tar.gz.sha256 || shasum -a 256 -c iris-gateway-bridge.tar.gz.sha256)) && \\',
  'mkdir -p ~/.hermes/plugins && \\',
  'tar -xzf "$tmp/iris-gateway-bridge.tar.gz" -C ~/.hermes/plugins && \\',
  'rm -rf "$tmp" && \\',
  'hermes plugins enable iris-gateway-bridge && hermes gateway restart',
].join('\n');

export function isBridgeUpdateActive(state: BridgeUpdateJobState | null | undefined): boolean {
  return Boolean(state && ACTIVE_BRIDGE_UPDATE_STATUSES.has(state.status));
}

export function describeHostBridgeUpdateState(
  state: BridgeUpdateJobState | null | undefined,
  nowSecs: number = Date.now() / 1000,
  /** The plugin version the gateway reports it is running, if known. */
  runningVersion: string | null = null,
): HostBridgeUpdateView | null {
  if (!state || !state.status || state.status === 'idle') return null;
  // The gateway keeps its last result; one that needs nothing from the user is shown for a while.
  if (
    (state.status === 'updated' || state.status === 'cancelled') &&
    state.updatedAt &&
    nowSecs - state.updatedAt > BRIDGE_SUCCESS_NOTICE_SECS
  ) {
    return null;
  }
  const toVer = formatVersionTag(state.toVersion);
  const fromVer = formatVersionTag(state.fromVersion);
  const msg = state.message?.trim() || null;

  switch (state.status) {
    case 'queued':
      return {
        status: state.status,
        tone: 'dim',
        title: toVer ? `Preparing bridge plugin ${toVer}…` : 'Preparing bridge plugin update…',
        detail: msg,
        active: true,
        canInterrupt: false,
        canCancel: Boolean(state.canCancel),
      };
    case 'downloading':
    case 'staging':
      return {
        status: state.status,
        tone: 'dim',
        title: toVer ? `Preparing bridge plugin ${toVer}…` : 'Preparing bridge plugin update…',
        detail: msg,
        active: true,
        canInterrupt: false,
        canCancel: false,
      };
    case 'restarting':
      return {
        status: state.status,
        tone: 'dim',
        title: toVer ? `Restarting gateway for ${toVer}…` : 'Restarting gateway…',
        detail: msg,
        active: true,
        canInterrupt: false,
        canCancel: false,
      };
    case 'waiting_for_idle': {
      const live = typeof state.liveSessions === 'number' && state.liveSessions > 0 ? state.liveSessions : 0;
      const bg = typeof state.backgroundTasks === 'number' && state.backgroundTasks > 0 ? state.backgroundTasks : 0;
      const parts: string[] = [];
      if (live > 0) parts.push(countLabel(live, 'live chat'));
      if (bg > 0) parts.push(countLabel(bg, 'background task'));
      const title =
        parts.length > 0
          ? `Waiting for ${parts.join(' and ')} to finish before restarting`
          : 'Waiting for running work to finish before restarting';
      const detail =
        msg && !msg.toLowerCase().startsWith('waiting for ')
          ? msg
          : 'The gateway will restart on its own once running work finishes, even if you close Iris.';
      return {
        status: state.status,
        tone: 'warn',
        title,
        detail,
        active: true,
        canInterrupt: state.canInterrupt !== false,
        canCancel: state.canCancel !== false,
      };
    }
    case 'verifying':
      return {
        status: state.status,
        tone: 'dim',
        title: toVer ? `Checking gateway health on ${toVer}…` : 'Checking gateway health…',
        detail: msg,
        active: true,
        canInterrupt: false,
        canCancel: false,
      };
    case 'restoring':
      return {
        status: state.status,
        tone: 'warn',
        title: fromVer ? `Restoring previous bridge plugin (${fromVer})…` : 'Restoring previous bridge plugin…',
        detail: msg,
        active: true,
        canInterrupt: false,
        canCancel: false,
      };
    case 'updated':
      // Bridge plugins up to 0.16.0 call an update done when the files are in place, even if
      // the gateway still runs the code from before.
      if (toVer && runningVersion && formatVersionTag(runningVersion) !== toVer) {
        return {
          status: state.status,
          tone: 'warn',
          title: `Restart this gateway to finish updating to ${toVer}`,
          detail: `The new plugin files are in place, but the gateway is still running ${formatVersionTag(runningVersion)}.`,
          active: false,
          canInterrupt: false,
          canCancel: false,
        };
      }
      return {
        status: state.status,
        tone: 'ok',
        title: toVer ? `Updated bridge plugin to ${toVer}` : 'Bridge plugin updated',
        detail: msg,
        active: false,
        canInterrupt: false,
        canCancel: false,
      };
    case 'cancelled':
      return {
        status: state.status,
        tone: 'dim',
        title: 'Bridge plugin update cancelled',
        detail: msg,
        active: false,
        canInterrupt: false,
        canCancel: false,
      };
    case 'failed_restored':
      return {
        status: state.status,
        tone: 'err',
        title: 'Update failed — previous bridge plugin restored',
        detail: msg,
        active: false,
        canInterrupt: false,
        canCancel: false,
      };
    case 'failed':
      return {
        status: state.status,
        tone: 'err',
        title: 'Update failed — manual check needed',
        detail: msg,
        active: false,
        canInterrupt: false,
        canCancel: false,
      };
    default:
      return {
        status: state.status,
        tone: 'dim',
        title: `Bridge update: ${state.status}`,
        detail: msg,
        active: false,
        canInterrupt: false,
        canCancel: false,
      };
  }
}

function formatVersionTag(raw: string | null | undefined): string | null {
  const cleaned = raw?.trim();
  if (!cleaned) return null;
  return cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned : `v${cleaned}`;
}

/**
 * Bridge plugin version and currency for one host card in Settings -> Hosts & gateways.
 * An offline, unreachable, connecting or unauthenticated host is always `unknown`, never
 * `current` or `behind`. Returns null before the first health answer arrives.
 */
export function describeHostBridgePlugin(
  health: HostHealthStatus | undefined,
): HostBridgePluginView | null {
  if (!health) return null;
  if (
    !health.online ||
    health.status === 'connecting' ||
    health.status === 'auth_error' ||
    health.status === 'offline' ||
    health.status === 'error'
  ) {
    return {
      state: 'unknown',
      tone: 'dim',
      text: 'Bridge plugin: unknown',
      detail: null,
      selfUpdateSupported: false,
      selfUpdateReason: null,
      updateState: null,
      bundledAvailable: false,
    };
  }
  const bridge = health.bridgePlugin;
  const bundledAvailable = Boolean(bridge?.bundledAvailable);
  if (!bridge || bridge.state === 'unknown') {
    return {
      state: 'unknown',
      tone: 'dim',
      text: 'Bridge plugin: unknown',
      detail: null,
      selfUpdateSupported: false,
      selfUpdateReason: null,
      updateState: null,
      bundledAvailable,
    };
  }
  const selfUpdateSupported = Boolean(bridge.selfUpdateSupported);
  const selfUpdateReason = bridge.selfUpdateReason?.trim() || null;
  const updateState = bridge.updateState && bridge.updateState.status !== 'idle' ? bridge.updateState : null;

  if (bridge.state === 'not_installed') {
    return {
      state: 'not_installed',
      tone: 'dim',
      text: 'Bridge plugin: not installed',
      detail: null,
      selfUpdateSupported: false,
      selfUpdateReason: null,
      updateState: null,
      bundledAvailable,
    };
  }
  const ver = formatVersionTag(bridge.version);
  if (bridge.state === 'current') {
    const missingAgents = (bridge.agents ?? [])
      .filter((a) => a.state === 'not_installed')
      .map((a) => a.agentName);
    return {
      state: 'current',
      tone: 'ok',
      text: ver ? `Bridge plugin: ${ver} · current` : 'Bridge plugin: current',
      detail: missingAgents.length > 0 ? `Not installed on ${missingAgents.join(', ')}.` : null,
      selfUpdateSupported,
      selfUpdateReason,
      updateState,
      bundledAvailable,
    };
  }
  // Behind
  const expected = formatVersionTag(bridge.expectedVersion);
  const text =
    bridge.fingerprintMismatch && ver
      ? `Bridge plugin: ${ver} · behind (code differs from this build)`
      : ver
        ? `Bridge plugin: ${ver} · behind${expected ? ` (Iris carries ${expected})` : ''}`
        : `Bridge plugin: older version · behind${expected ? ` (Iris carries ${expected})` : ''}`;
  const behindDetails = (bridge.agents ?? [])
    .filter((a) => a.state === 'behind')
    .map((a) => {
      const av = formatVersionTag(a.version);
      const reason = a.fingerprintMismatch && av ? `${av}, code differs` : av ?? 'older version';
      return `${a.agentName} (${reason})`;
    });
  const detail =
    behindDetails.length > 0
      ? `Behind on ${behindDetails.join(', ')}.`
      : bridge.behindAgents && bridge.behindAgents.length > 0
        ? `Behind on ${bridge.behindAgents.join(', ')}.`
        : null;
  return {
    state: 'behind',
    tone: 'warn',
    text,
    detail,
    selfUpdateSupported,
    selfUpdateReason,
    updateState,
    bundledAvailable,
  };
}

/** Heading and tone for a connection test result; the result's own message gives the detail. */
export function describeConnectionTest(result: ConnectionTestResult): { tone: Tone; title: string } {
  switch (result.outcome) {
    case 'native_ready':
      return { tone: 'ok', title: 'Native connection ready' };
    case 'hermes_not_found':
      return { tone: 'err', title: 'Hermes not found' };
    case 'gateway_not_running':
      return { tone: 'warn', title: 'Local gateway not running' };
    case 'native_unsupported_use_http':
      return { tone: 'warn', title: 'Native mode unsupported' };
    case 'refused':
      return { tone: 'err', title: 'Native connection refused' };
    case 'healthy':
      return { tone: 'ok', title: result.tokenChecked ? 'Healthy' : 'Reachable' };
    case 'degraded':
      return { tone: 'warn', title: 'Reachable, with a problem' };
    case 'token_required':
      return { tone: 'warn', title: 'Reachable, gateway key needed' };
    case 'token_rejected':
      return { tone: 'err', title: 'Reachable, gateway key rejected' };
    case 'not_a_gateway':
      return { tone: 'err', title: 'Not a Hermes gateway' };
    case 'invalid_url':
      return { tone: 'err', title: 'Address not valid' };
    case 'unreachable':
    default:
      return { tone: 'err', title: 'Unreachable' };
  }
}

/** Pick a clean default display name when one-click attaching a root-profile agent to a host. */
export function suggestDefaultAgentName(
  host: Pick<HostView, 'name' | 'isLocal'>,
  agents: readonly Pick<AgentConfig, 'name'>[],
): string {
  const taken = new Set(agents.map((a) => a.name.trim().toLowerCase()));
  const base =
    host.isLocal && !taken.has('primary') ? 'Primary' : host.name.trim() || 'Primary';
  if (!taken.has(base.toLowerCase())) return base;
  for (let n = 2; n < 1000; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.has(candidate.toLowerCase())) return candidate;
  }
  return base;
}

// --- Agents -------------------------------------------------------------------------------

/**
 * Agent colors offered by the picker. These are the accent and status hues of the Iris theme
 * (`src/theme/dusk.css`) plus the color new agents get by default.
 */
export const AGENT_COLOR_PALETTE: readonly { value: string; label: string }[] = [
  { value: '#9080f8', label: 'Violet' },
  { value: '#6366f1', label: 'Indigo' },
  { value: '#6f9bff', label: 'Blue' },
  { value: '#8ce5f2', label: 'Cyan' },
  { value: '#5fd39a', label: 'Green' },
  { value: '#ebb565', label: 'Amber' },
  { value: '#f2738c', label: 'Rose' },
  { value: '#c4baff', label: 'Lavender' },
];

export const DEFAULT_AGENT_COLOR = '#6366f1';

/** `#rrggbb` in lower case for `#rgb` or `#rrggbb` input; null for anything else. */
export function normalizeHexColor(raw: string): string | null {
  const hex = raw.trim().replace(/^#/, '');
  if (raw.trim()[0] !== '#' || !/^[0-9a-fA-F]+$/.test(hex)) return null;
  if (hex.length === 6) return `#${hex.toLowerCase()}`;
  if (hex.length === 3) {
    return `#${[...hex].map((c) => c + c).join('').toLowerCase()}`;
  }
  return null;
}

export function isPaletteColor(raw: string): boolean {
  const color = normalizeHexColor(raw);
  return color !== null && AGENT_COLOR_PALETTE.some((c) => c.value === color);
}

/** First palette color no agent uses yet, so a new agent is easy to tell apart. */
export function suggestAgentColor(agents: readonly Pick<AgentConfig, 'color'>[]): string {
  const used = new Set(agents.map((a) => normalizeHexColor(a.color)));
  return AGENT_COLOR_PALETTE.find((c) => !used.has(c.value))?.value ?? DEFAULT_AGENT_COLOR;
}

export interface AgentForm {
  name: string;
  color: string;
  hostId: string;
  profile: string;
  defaultProject: string;
}

export function agentFormFrom(agent: AgentConfig): AgentForm {
  return {
    name: agent.name,
    color: normalizeHexColor(agent.color) ?? agent.color,
    hostId: agent.hostId,
    profile: agent.profile ?? '',
    defaultProject: agent.defaultProject ?? '',
  };
}

export function validateAgentForm(
  form: AgentForm,
  agents: readonly AgentConfig[],
  hosts: readonly Pick<HostView, 'id'>[],
  editingId: string | null,
): FieldErrors {
  const errors: FieldErrors = {};
  const nameError = validateName(form.name);
  if (nameError) errors.name = nameError;

  if (!normalizeHexColor(form.color)) {
    errors.color = 'Enter a color as a hex value such as #6366f1.';
  }

  const hostExists = hosts.some((h) => h.id === form.hostId);
  if (!hostExists) errors.hostId = 'Choose a host for this agent.';

  const profile = form.profile.trim();
  if (profile && (profile.length > MAX_PROFILE_CHARS || !/^[A-Za-z0-9._-]+$/.test(profile))) {
    errors.profile =
      'A profile name can contain letters, digits, hyphens, underscores and dots only.';
  } else if (hostExists) {
    const clash = agents.find(
      (a) => a.id !== editingId && a.hostId === form.hostId && profileKey(a.profile) === profile,
    );
    if (clash) errors.profile = `Agent "${clash.name}" already uses this host and profile.`;
  }
  return errors;
}

export function toAgentInput(form: AgentForm): AgentInput {
  return {
    name: form.name.trim(),
    color: normalizeHexColor(form.color) ?? form.color.trim(),
    hostId: form.hostId,
    profile: orNull(form.profile),
    defaultProject: orNull(form.defaultProject),
  };
}

/**
 * Profile names to offer for an agent on `hostId`: the ones the host reported plus the ones
 * other agents on that host already name, without duplicates, sorted.
 */
export function profileChoices(
  suggested: readonly string[],
  agents: readonly AgentConfig[],
  hostId: string,
): string[] {
  const seen = new Map<string, string>();
  const add = (name: string | null | undefined) => {
    const trimmed = name?.trim();
    if (trimmed && !seen.has(trimmed.toLowerCase())) seen.set(trimmed.toLowerCase(), trimmed);
  };
  suggested.forEach(add);
  agentsOnHost(agents, hostId).forEach((a) => add(a.profile));
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

/** Id of the configured project whose folder is exactly this path, if any. */
export function projectIdForPath(
  path: string | null | undefined,
  projects: readonly ProjectConfig[],
): string | null {
  const key = path?.trim() ? normalizePathKey(path) : '';
  if (!key) return null;
  return projects.find((p) => normalizePathKey(p.path) === key)?.id ?? null;
}

// --- Projects -----------------------------------------------------------------------------

export interface ProjectForm {
  name: string;
  path: string;
  /** `agents[].id`, or empty for the automatic choice. */
  defaultAgentId?: string;
}

function folderBasename(path: string): string {
  const parts = path.trim().replace(/\\/g, '/').split('/').filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/** The name a project gets: the one typed, or the folder's own name when left empty. */
export function effectiveProjectName(form: ProjectForm): string {
  return form.name.trim() || folderBasename(form.path);
}

export function validateProjectForm(
  form: ProjectForm,
  projects: readonly ProjectConfig[],
  editingId: string | null,
): FieldErrors {
  const errors: FieldErrors = {};
  const others = projects.filter((p) => p.id !== editingId);
  const path = form.path.trim();

  if (!path) {
    errors.path = 'Enter the project folder as it is on the gateway host.';
  } else {
    const clash = others.find((p) => normalizePathKey(p.path) === normalizePathKey(path));
    if (clash) errors.path = `Project "${clash.name}" already uses this folder.`;
  }

  const name = effectiveProjectName(form);
  const nameError = validateName(name);
  if (nameError) errors.name = nameError;
  else if (others.some((p) => p.name.trim().toLowerCase() === name.toLowerCase())) {
    errors.name = 'Another project already uses this name.';
  }
  return errors;
}

export function toProjectInput(form: ProjectForm): ProjectInput {
  return {
    name: form.name.trim(),
    path: form.path.trim(),
    defaultAgentId: form.defaultAgentId?.trim() || null,
  };
}

/** Agents whose default project is exactly this project's folder. */
export function agentsUsingProject(
  agents: readonly AgentConfig[],
  project: Pick<ProjectConfig, 'path'>,
): AgentConfig[] {
  const key = normalizePathKey(project.path);
  return agents.filter((a) => a.defaultProject?.trim() && normalizePathKey(a.defaultProject) === key);
}

/** "1 agent" / "3 agents". */
export function countLabel(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

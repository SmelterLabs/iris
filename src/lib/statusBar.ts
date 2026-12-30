import { shortSha } from './deploy';
import { hasBrandIcon, type IconId } from './labIcons';
import type {
  AccountPoolSnapshot,
  CompanionGatewayUpdateBatch,
  DeployStatus,
  HostHealthStatus,
  RunUsage,
  SessionMetrics,
  TurnRate,
  UpdateCheckResult,
} from './types';

/**
 * Everything the bottom status bar shows, as plain functions with no Svelte or DOM dependency.
 *
 * The bar is a list of segments. Each segment is produced by one `describe…` function that
 * turns data into a `StatusSegment` (text, tone, tooltip). `StatusBar.svelte` renders the list
 * and knows nothing about what a segment means, so a new item is one function plus one entry
 * in `COLLAPSE_STEPS`.
 *
 * Rule for every segment: a figure that is not known is shown as a dash with a tooltip saying
 * what is needed. Nothing is estimated silently and nothing defaults to zero.
 */

export const DASH = '—';
export const BRIDGE_PLUGIN = 'iris-gateway-bridge';

export type SegmentTone = 'normal' | 'dim' | 'ok' | 'warn' | 'danger' | 'accent';
export type SegmentIcon = 'flame' | 'snowflake' | 'cache' | 'bolt' | 'update' | 'behind' | 'chevron-up';
export type SegmentMode = 'full' | 'compact' | 'hidden';
export type SegmentAction = 'open-update' | 'open-hosts' | 'show-details' | 'open-gpus';

/**
 * Semantic theme color token for status bar icons that carry their own meaning
 * (warm cache flame, cold cache snowflake, tokens/sec bolt). Null inherits the segment tone.
 */
const STATUS_BAR_ICON_COLOR: Partial<Record<SegmentIcon, string>> = {
  flame: 'var(--status-icon-warm)',
  snowflake: 'var(--status-icon-cold)',
  bolt: 'var(--status-icon-bolt)',
};

export function statusBarIconColor(icon: SegmentIcon): string | null {
  return STATUS_BAR_ICON_COLOR[icon] ?? null;
}

export interface StatusSegment {
  id: string;
  side: 'left' | 'right';
  icon: SegmentIcon | null;
  /** The text shown at full width. */
  text: string;
  /** The text shown when collapsed; '' means the icon alone. Null: this segment has no collapsed form. */
  compactText: string | null;
  tone: SegmentTone;
  tooltip: string;
  /** Makes the segment a button. */
  action: SegmentAction | null;
  /** Short name for assistive technology, e.g. "Prompt cache". */
  label: string;
}

// --------------------------------------------------------------------------- formatting

function trimZero(value: string): string {
  return value.endsWith('.0') ? value.slice(0, -2) : value;
}

/** `842`, `8.4k`, `12.4k`, `1.2M`: keep a tenth of a thousand up to six digits. */
export function formatCompactTokens(count: number): string {
  if (!Number.isFinite(count) || count < 0) return DASH;
  const n = Math.round(count);
  if (n < 1000) return String(n);
  if (n < 100_000) return `${trimZero((Math.floor(n / 100) / 10).toFixed(1))}k`;
  if (n < 1_000_000) return `${Math.floor(n / 1000)}k`;
  if (n < 10_000_000) return `${trimZero((Math.floor(n / 100_000) / 10).toFixed(1))}M`;
  return `${Math.floor(n / 1_000_000)}M`;
}

/** `84,000`: exact figures for tooltips. */
export function formatExactTokens(count: number): string {
  return Math.round(count).toLocaleString('en-US');
}

/** `0.8s`, `12s`, `1m 05s`. */
export function formatSeconds(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return DASH;
  const seconds = ms / 1000;
  if (seconds < 10) return `${seconds.toFixed(1)}s`;
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const whole = Math.round(seconds);
  return `${Math.floor(whole / 60)}m ${String(whole % 60).padStart(2, '0')}s`;
}

/** A local date and time for tooltips; '' for a value that is not a date. */
export function formatDateTime(value: string | number | null | undefined): string {
  if (value === null || value === undefined || value === '') return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

// --------------------------------------------------------------------------- session metrics

/** `SessionMetrics` plus what Iris adds when it receives them. */
export interface SessionMetricsView extends SessionMetrics {
  /** Local time the answer arrived. */
  fetchedAtMs: number;
  /**
   * When the prompt cache goes cold on this computer's clock. 0 means certainly cold; null
   * means unknown.
   */
  cacheWarmUntilMs: number | null;
}

/**
 * Translates the gateway's cache deadline onto the local clock. The gateway reports its own
 * `now` with the deadline, so the time left is right even when the two clocks disagree.
 */
export function toSessionMetricsView(metrics: SessionMetrics, fetchedAtMs: number): SessionMetricsView {
  const warmUntil = metrics.cache.warmUntil;
  let cacheWarmUntilMs: number | null = null;
  if (typeof warmUntil === 'number' && Number.isFinite(warmUntil)) {
    if (warmUntil <= 0) {
      cacheWarmUntilMs = 0;
    } else if (typeof metrics.gatewayNow === 'number' && metrics.gatewayNow > 0) {
      cacheWarmUntilMs = fetchedAtMs + (warmUntil - metrics.gatewayNow) * 1000;
    } else {
      cacheWarmUntilMs = warmUntil * 1000;
    }
  }
  return { ...metrics, fetchedAtMs, cacheWarmUntilMs };
}

/**
 * Decides what to keep when a new answer arrives for a session.
 *
 * After a gateway restart the gateway no longer remembers the last turn: it answers from its
 * session store (`stored`) or with nothing (`none`). Those answers carry no context size, so
 * the figures of the last turn Iris already holds are kept, and only a cache deadline the
 * store still knows replaces the old one. Anything measured from a turn replaces everything.
 */
export function mergeSessionMetrics(
  prev: SessionMetricsView | null | undefined,
  next: SessionMetricsView,
): SessionMetricsView {
  if (!prev || !prev.bridgeAvailable || !next.bridgeAvailable) return next;
  if (next.source === 'live' || next.source === 'last_turn') return next;
  if (prev.source === 'stored' || prev.source === 'none') return next;
  if (next.cacheWarmUntilMs === null) return prev;
  return { ...prev, cache: next.cache, cacheWarmUntilMs: next.cacheWarmUntilMs };
}

// --------------------------------------------------------------------------- session tokens

/** One line per known figure: `Last turn: input 1,200 · output 640 · …`. Null when none is known. */
export function tokenBreakdownLine(
  metrics: SessionMetricsView | null,
  lastUsage: RunUsage | null,
): string | null {
  const parts: string[] = [];
  const add = (label: string, value: number | null | undefined) => {
    if (typeof value === 'number' && Number.isFinite(value)) {
      parts.push(`${label} ${formatExactTokens(value)}`);
    }
  };
  const fromBridge = metrics?.bridgeAvailable && metrics.source !== 'none' ? metrics : null;
  if (fromBridge) {
    add('input', fromBridge.tokens.input);
    add('output', fromBridge.tokens.output);
    add('cached', fromBridge.tokens.cacheRead);
    add('cache write', fromBridge.tokens.cacheWrite);
    add('reasoning', fromBridge.tokens.reasoning);
    if (parts.length === 0) return null;
    const scope = fromBridge.tokenScope === 'session' ? 'Whole session' : 'Last turn';
    return `${scope}: ${parts.join(' · ')}`;
  }
  if (lastUsage) {
    // The stock gateway reports the whole prompt as input and does not report reasoning.
    add('prompt', lastUsage.input_tokens);
    add('output', lastUsage.output_tokens);
    add('cached', lastUsage.cache_read_tokens);
    add('cache write', lastUsage.cache_write_tokens);
    if (parts.length > 0) return `Last turn: ${parts.join(' · ')}`;
  }
  return null;
}

export interface SessionSegmentInput {
  metrics: SessionMetricsView | null;
  /** Token totals of the last turn from the gateway's own run stream; works without the plugin. */
  lastUsage: RunUsage | null;
  /** The model the session is set to, used until the gateway names the one that served a turn. */
  sessionModel: string | null;
}

// --------------------------------------------------------------------------- prompt cache

export type CacheState = 'warm' | 'cold' | 'unknown';

export function cacheState(warmUntilMs: number | null | undefined, nowMs: number): CacheState {
  if (typeof warmUntilMs !== 'number' || !Number.isFinite(warmUntilMs)) return 'unknown';
  return nowMs < warmUntilMs ? 'warm' : 'cold';
}

/**
 * Time left on a warm cache: `1h 5m`, `4m`, then seconds in the last minute (`60s` … `1s`).
 * Minutes are whole minutes left; seconds are rounded up, so `1s` is the last text before cold.
 */
export function cacheTimeLeftLabel(remainingMs: number): string {
  const remaining = Math.max(0, remainingMs);
  if (remaining <= 60_000) return `${Math.ceil(remaining / 1000)}s`;
  const totalMinutes = Math.floor(remaining / 60_000);
  const hours = Math.floor(totalMinutes / 60);
  const minutes = totalMinutes % 60;
  if (hours === 0) return `${minutes}m`;
  return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
}

/**
 * Milliseconds until the countdown text next changes (or the cache goes cold), so the bar can
 * run one timer that fires only when there is something new to draw: once a minute, then once
 * a second in the last minute. Null when nothing is counting down.
 */
export function cacheNextChangeDelayMs(
  warmUntilMs: number | null | undefined,
  nowMs: number,
): number | null {
  if (cacheState(warmUntilMs, nowMs) !== 'warm') return null;
  const remaining = (warmUntilMs as number) - nowMs;
  if (remaining <= 60_000) {
    const step = remaining % 1000;
    return step === 0 ? 1000 : step;
  }
  // The label shows whole minutes, so it changes when the next lower minute is reached.
  return (remaining % 60_000) + 1;
}

const CACHE_UNKNOWN_REASONS: Record<string, string> = {
  no_cache_activity: 'The last turn used no prompt cache.\nThis model or provider may not cache prompts.',
  storage_unavailable: 'The gateway could not read this session’s cache record.',
};

function cacheTokensLine(metrics: SessionMetricsView | null, lastUsage: RunUsage | null): string | null {
  const known = (v: number | null | undefined): v is number => typeof v === 'number' && Number.isFinite(v);
  if (metrics?.bridgeAvailable && metrics.source !== 'none') {
    const { cacheRead, cacheWrite } = metrics.tokens;
    if (!known(cacheRead) && !known(cacheWrite)) return null;
    const scope = metrics.tokenScope === 'session' ? 'Whole session' : 'Last turn';
    return `${scope}: ${known(cacheRead) ? formatExactTokens(cacheRead) : DASH} cached tokens read, ${
      known(cacheWrite) ? formatExactTokens(cacheWrite) : DASH
    } written`;
  }
  if (lastUsage && (known(lastUsage.cache_read_tokens) || known(lastUsage.cache_write_tokens))) {
    return `Last turn: ${
      known(lastUsage.cache_read_tokens) ? formatExactTokens(lastUsage.cache_read_tokens) : DASH
    } cached tokens read, ${
      known(lastUsage.cache_write_tokens) ? formatExactTokens(lastUsage.cache_write_tokens) : DASH
    } written`;
  }
  return null;
}

export function describeCache(input: SessionSegmentInput, nowMs: number): StatusSegment {
  const { metrics, lastUsage } = input;
  const base = { id: 'cache', side: 'left' as const, action: null, label: 'Prompt cache' };
  const tokens = cacheTokensLine(metrics, lastUsage);
  const state = metrics?.bridgeAvailable ? cacheState(metrics.cacheWarmUntilMs, nowMs) : 'unknown';

  if (state === 'warm' && metrics) {
    const warmUntilMs = metrics.cacheWarmUntilMs as number;
    const until = new Date(warmUntilMs).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    const lifetime = metrics.cache.tier
      ? `Cache lifetime: ${metrics.cache.tier}${metrics.cache.confidence ? ` (${metrics.cache.confidence})` : ''}`
      : null;
    const left = cacheTimeLeftLabel(warmUntilMs - nowMs);
    return {
      ...base,
      icon: 'flame',
      text: `Cache warm · ${left}`,
      compactText: left,
      tone: 'ok',
      tooltip: [
        `Prompt cache is warm until ${until}: your next message reuses it, so it costs less and starts faster.`,
        lifetime,
        tokens,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  if (state === 'cold') {
    return {
      ...base,
      icon: 'snowflake',
      text: 'Cache cold',
      compactText: '',
      tone: 'warn',
      tooltip: [
        'Prompt cache is cold: your next message re-processes the whole prompt at full price.',
        tokens,
      ]
        .filter(Boolean)
        .join('\n'),
    };
  }

  let reason: string;
  if (!metrics) {
    reason = 'Not loaded yet.';
  } else if (!metrics.bridgeAvailable) {
    reason = `Expiry not reported by this gateway.\nInstall the optional ${BRIDGE_PLUGIN} plugin on the gateway to see it.`;
  } else if (metrics.source === 'none') {
    reason = 'Known after the next turn in this session.';
  } else {
    reason =
      CACHE_UNKNOWN_REASONS[metrics.cache.reason ?? ''] ??
      'How long this model or provider keeps its cache is not known,\nso no expiry is shown.';
  }
  return {
    ...base,
    icon: 'cache',
    text: `Cache ${DASH}`,
    compactText: '',
    tone: 'dim',
    tooltip: ['Prompt cache', reason, tokens].filter(Boolean).join('\n'),
  };
}

// --------------------------------------------------------------------------- turn tokens

/** Use a single run report. Metrics can cover the whole session or a different model request. */
export function describeTurnTokens(
  runUsage: RunUsage | null,
  lastUsage: RunUsage | null,
  streaming: boolean,
): StatusSegment {
  const usage = runUsage ?? lastUsage;
  const known = (n?: number): n is number => n !== undefined && Number.isFinite(n) && n >= 0;
  const compact = (n?: number) => known(n) ? formatCompactTokens(n) : DASH;
  const exact = (n?: number) => known(n) ? formatExactTokens(n) : DASH;
  const input = usage?.input_tokens;
  const output = usage?.output_tokens;
  const scope = runUsage && streaming ? 'This turn' : 'Last reported turn';
  const lines = usage
    ? [scope, `Input: ${exact(input)} · Output: ${exact(output)}`]
    : ['Turn tokens', 'Waiting for the gateway to report usage for this chat.'];
  if (known(usage?.cache_read_tokens)) lines.push(`Cache read: ${exact(usage.cache_read_tokens)}`);
  if (known(usage?.cache_write_tokens)) lines.push(`Cache write: ${exact(usage.cache_write_tokens)}`);
  if (usage && (!known(input) || !known(output))) lines.push('A dash means the count was not reported.');
  return {
    id: 'turn-tokens',
    side: 'left',
    icon: null,
    text: `${compact(input)} in · ${compact(output)} out`,
    compactText: null,
    tone: known(input) || known(output) ? 'normal' : 'dim',
    action: 'show-details',
    label: 'Turn tokens',
    tooltip: lines.join('\n'),
  };
}

// --------------------------------------------------------------------------- tokens per second

export function formatRate(rate: TurnRate): string {
  const value = rate.tokensPerSecond;
  const shown = value < 10 ? trimZero(value.toFixed(1)) : String(Math.round(value));
  return `${rate.approximate ? '~' : ''}${shown} t/s`;
}

export interface RateInput {
  /** The estimate for a turn that is streaming now; null when idle or not measurable yet. */
  live: TurnRate | null;
  /** The measured rate of the last finished turn. */
  last: TurnRate | null;
  streaming: boolean;
}

export function describeRate(input: RateInput): StatusSegment {
  const base = {
    id: 'rate',
    side: 'left' as const,
    icon: 'bolt' as const,
    action: null,
    compactText: null,
    label: 'Tokens per second',
  };
  const streamDefinition =
    'Output tokens per second while generating; the wait for the first token is not counted.';
  const modelTimeDefinition =
    'Effective output tokens per second across active model time; tool execution and wait pauses are excluded.';
  const rate = input.streaming ? input.live : input.last;

  if (!rate) {
    return {
      ...base,
      text: `${DASH} t/s`,
      tone: 'dim',
      tooltip: [
        'Tokens per second',
        input.streaming ? 'Waiting for the first tokens of this turn.' : 'Shown after a turn finishes in this window.',
        streamDefinition,
      ].join('\n'),
    };
  }

  const ttft =
    rate.timeToFirstTokenMs === null
      ? 'Time to first token: not measured'
      : `Time to first token: ${formatSeconds(rate.timeToFirstTokenMs)}`;
  const isModelTime = !input.streaming && rate.basis === 'model_time';
  const basis = input.streaming
    ? `About ${formatExactTokens(rate.outputTokens)} tokens in ${formatSeconds(rate.generationMs)} so far, estimated from the streamed text. The measured rate replaces it when the turn ends.`
    : isModelTime
      ? `${formatExactTokens(rate.outputTokens)} output tokens in ${formatSeconds(rate.generationMs)} of model time (tool and wait time excluded).`
      : `${formatExactTokens(rate.outputTokens)} output tokens in ${formatSeconds(rate.generationMs)} of generation${
          rate.approximate ? ' (approximate: the end of the turn was not seen on the stream)' : ''
        }.`;
  const definition = isModelTime ? modelTimeDefinition : streamDefinition;
  return {
    ...base,
    text: formatRate(rate),
    tone: input.streaming ? 'accent' : 'normal',
    tooltip: [input.streaming ? 'Tokens per second, this turn' : 'Tokens per second, last turn', basis, ttft, definition].join('\n'),
  };
}

// --------------------------------------------------------------------------- message count

/** `201 msgs` for the session in view; null when the count is not known. */
export function describeMessageCount(count: number | null | undefined): StatusSegment | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count < 0) return null;
  const n = Math.floor(count);
  return {
    id: 'messages',
    side: 'left',
    icon: null,
    text: `${n} ${n === 1 ? 'msg' : 'msgs'}`,
    compactText: null,
    tone: 'dim',
    action: null,
    label: 'Messages',
    tooltip: `${formatExactTokens(n)} ${n === 1 ? 'message' : 'messages'} in this session.`,
  };
}

// --------------------------------------------------------------------------- version

export interface VersionInput {
  appVersion: string;
  buildSha: string;
  buildDate: string;
  /** The latest answer of the update check the update banner already runs; null before the first. */
  status: DeployStatus | null;
  /** Local time of that answer. */
  checkedAtMs: number | null;
  /** Optional channel-aware update check result (`Stable` or `Main`). */
  updateCheck?: UpdateCheckResult | null;
  /** Release tag used to measure the build's commit count. */
  latestTag?: string | null;
  /** Commits this build is ahead of `latestTag` (`0` on an exact tag). */
  commitsAheadOfTag?: number | null;
}

/** `3 behind`; null when the count is zero or unknown. */
export function commitsBehindLabel(count: number | null | undefined): string | null {
  if (typeof count !== 'number' || !Number.isFinite(count) || count <= 0) return null;
  return `${Math.floor(count)} behind`;
}

/** True when the update check found something to install on the active channel. */
export function updateAvailable(
  status: DeployStatus | null,
  updateCheck?: UpdateCheckResult | null,
): boolean {
  if (status?.buildingApp) return false;
  if (updateCheck !== undefined) {
    return Boolean(updateCheck?.updateAvailable);
  }
  return Boolean(status && status.appStale);
}

/** Connected Hermes gateway version segment, clearly separated from the Iris app version. */
export function describeHermesVersion(
  hermesVersion: string | null | undefined,
  hostName?: string | null,
): StatusSegment | null {
  const cleaned = hermesVersion?.trim();
  if (!cleaned || cleaned.toLowerCase() === 'unknown') return null;
  const formatted = cleaned.startsWith('v') || cleaned.startsWith('V') ? cleaned : `v${cleaned}`;
  return {
    id: 'hermes-version',
    side: 'right',
    icon: null,
    text: `Hermes ${formatted}`,
    compactText: null,
    tone: 'dim',
    action: null,
    label: 'Hermes gateway version',
    tooltip: [
      `Hermes gateway ${formatted}`,
      hostName ? `Host: ${hostName}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** Older builds can report a count measured from a different release. */
export function formatAppVersion({
  appVersion, latestTag, commitsAheadOfTag: count,
}: Pick<VersionInput, 'appVersion' | 'latestTag' | 'commitsAheadOfTag'>) {
  const tag = `v${appVersion}`;
  if ((latestTag && latestTag !== tag) || !count || !Number.isFinite(count) || count < 1) {
    return { version: tag, aheadLine: null };
  }
  const ahead = Math.floor(count);
  return {
    version: `${tag}+${ahead}`,
    aheadLine: `${ahead} commit${ahead === 1 ? '' : 's'} ahead of ${tag}`,
  };
}

export function describeVersion(input: VersionInput): StatusSegment {
  const sha = shortSha(input.status?.runningBuildSha ?? input.buildSha);
  const { version, aheadLine } = formatAppVersion(input);
  const status = input.status;
  const updateCheck = input.updateCheck ?? null;

  const built = formatDateTime(input.buildDate === 'unstamped' ? null : input.buildDate);
  const installed = formatDateTime(
    status?.runningExeModifiedSecs ? status.runningExeModifiedSecs * 1000 : null,
  );
  // Lines are kept short: a tooltip next to the right edge of the screen cannot grow leftwards.
  const updatedLine = built
    ? `Last updated: ${built} (built)`
    : installed
      ? `Last updated: ${installed} (installed)`
      : 'Last updated: unknown';

  let latestLine: string;
  if (updateCheck) {
    const channelName = updateCheck.channel === 'main' ? 'Main' : 'Stable';
    latestLine = `Channel: ${channelName} — ${updateCheck.summary}`;
  } else if (!status) {
    latestLine = 'Latest available: not checked yet';
  } else if (!status.repoAvailable) {
    latestLine = 'Latest available: unknown (no source folder to compare with)';
  } else {
    const latestSha = shortSha(status.repoHeadSha);
    const latest = [status.repoHeadVersion ? `v${status.repoHeadVersion}` : null, latestSha]
      .filter(Boolean)
      .join(' · ');
    const behind = commitsBehindLabel(status.commitsBehind);
    latestLine = `Latest available: ${latest || 'unknown'}${behind ? ` (${behind})` : latestSha && latestSha === sha ? ' (up to date)' : ''}`;
  }
  const checked = formatDateTime(
    updateCheck ? updateCheck.checkedAtSecs * 1000 : input.checkedAtMs,
  );

  return {
    id: 'version',
    side: 'right',
    icon: null,
    text: sha ? `Iris ${version} · ${sha}` : `Iris ${version}`,
    compactText: `Iris ${version}`,
    tone: 'normal',
    action: null,
    label: 'Iris app version',
    tooltip: [
      `Iris app ${version}${sha ? `, build ${sha}` : ''}`,
      aheadLine,
      updatedLine,
      latestLine,
      checked ? `Last checked: ${checked}` : null,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

/** The `3 behind` segment for Iris app commits; hidden on Stable so main commits never create noise. */
export function describeBehind(
  status: DeployStatus | null,
  updateCheck?: UpdateCheckResult | null,
): StatusSegment | null {
  let count: number | null | undefined;
  if (updateCheck !== undefined) {
    if (!updateCheck || updateCheck.channel !== 'main') return null;
    count = updateCheck.commitsBehind;
  } else {
    count = status?.commitsBehind;
  }
  const label = commitsBehindLabel(count);
  if (!label || typeof count !== 'number') return null;
  return {
    id: 'behind',
    side: 'right',
    icon: 'behind',
    text: `Iris ${label}`,
    compactText: null,
    tone: 'normal',
    action: null,
    label: 'Iris commits behind',
    tooltip: `${count} newer Iris commit${count === 1 ? '' : 's'} available on main.`,
  };
}

/** The new-version marker; null when the update check found nothing to install. */
export function describeUpdate(
  status: DeployStatus | null,
  updateCheck?: UpdateCheckResult | null,
): StatusSegment | null {
  if (!updateAvailable(status, updateCheck)) return null;
  const target = updateCheck?.latestVersion ? ` (${updateCheck.latestVersion})` : '';
  return {
    id: 'update',
    side: 'right',
    icon: 'update',
    text: 'Update available',
    compactText: '',
    tone: 'warn',
    action: 'open-update',
    label: 'Update available',
    tooltip: `A newer Iris update${target} is ready. Click to view details and update.`,
  };
}

/** Connected hosts whose gateway bridge plugin is behind this Iris build. */
export function behindBridgeHosts(
  hostStates: readonly HostHealthStatus[] | null | undefined,
): HostHealthStatus[] {
  if (!hostStates || hostStates.length === 0) return [];
  return hostStates.filter(
    (host) =>
      host.online &&
      host.status !== 'connecting' &&
      host.status !== 'auth_error' &&
      host.status !== 'offline' &&
      host.status !== 'error' &&
      host.bridgePlugin?.state === 'behind',
  );
}

export type BatchGatewayOutcomeKind = 'updated' | 'waiting' | 'failed_restored' | 'handoff_failed';

export interface BatchGatewayOutcome {
  hostId: string;
  hostName: string;
  kind: BatchGatewayOutcomeKind;
  summary: string;
}

const ACTIVE_BRIDGE_JOB_STATUSES = new Set([
  'queued',
  'downloading',
  'staging',
  'restarting',
  'waiting_for_idle',
  'verifying',
  'restoring',
]);

/** Grace window after hand-off where a restarting/reconnecting host counts as still waiting. */
const HANDOFF_RECONNECT_GRACE_SECS = 5 * 60;

/**
 * Evaluate each companion gateway from the most recent Iris update batch against live host health.
 */
export function evaluateBridgeUpdateBatch(
  batch: CompanionGatewayUpdateBatch | null | undefined,
  hostStates: readonly HostHealthStatus[] | null | undefined,
  nowSecs: number = Math.floor(Date.now() / 1000),
): BatchGatewayOutcome[] {
  if (!batch || batch.entries.length === 0) return [];
  const byId = new Map((hostStates ?? []).map((h) => [h.hostId, h]));

  return batch.entries.map((entry) => {
    const host = byId.get(entry.hostId);
    const bp = host?.bridgePlugin;
    const job = bp?.updateState;
    const liveOnline = Boolean(
      host &&
        host.online &&
        host.status !== 'connecting' &&
        host.status !== 'auth_error' &&
        host.status !== 'offline' &&
        host.status !== 'error',
    );
    const jobUpdatedAfterBatch = Boolean(
      job?.updatedAt && job.updatedAt >= batch.startedAtSecs - 10,
    );

    const describeLiveJob = (): BatchGatewayOutcome | null => {
      if (!liveOnline || !job) return null;
      if (job.status === 'failed_restored') {
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'failed_restored',
          summary: job.message?.trim() || 'failed and previous plugin restored',
        };
      }
      if (job.status === 'failed') {
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'handoff_failed',
          summary: job.message?.trim() || 'update failed — manual check needed',
        };
      }
      if (job.status === 'cancelled') {
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'handoff_failed',
          summary: job.message?.trim() || 'update cancelled',
        };
      }
      if (job.status === 'waiting_for_idle') {
        const live = typeof job.liveSessions === 'number' && job.liveSessions > 0 ? job.liveSessions : 0;
        const bg = typeof job.backgroundTasks === 'number' && job.backgroundTasks > 0 ? job.backgroundTasks : 0;
        const parts: string[] = [];
        if (live > 0) parts.push(`${live} live chat${live === 1 ? '' : 's'}`);
        if (bg > 0) parts.push(`${bg} background task${bg === 1 ? '' : 's'}`);
        const waitingText =
          parts.length > 0
            ? `waiting for ${parts.join(' and ')} to finish`
            : 'waiting for running work to finish';
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'waiting',
          summary: waitingText,
        };
      }
      if (ACTIVE_BRIDGE_JOB_STATUSES.has(job.status)) {
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'waiting',
          summary: job.message?.trim() || 'updating…',
        };
      }
      if (job.status === 'updated') {
        const toVer = job.toVersion?.trim();
        return {
          hostId: entry.hostId,
          hostName: entry.hostName,
          kind: 'updated',
          summary: toVer ? `updated to v${toVer.replace(/^[vV]/, '')}` : 'updated',
        };
      }
      return null;
    };

    if (entry.handoff === 'handoff_failed') {
      // A slow download (e.g. Main tarball) can outlast the brief hand-off window while the
      // gateway still accepts and runs the job; reconcile against any live job newer than the batch.
      if (jobUpdatedAfterBatch) {
        const reconciled = describeLiveJob();
        if (reconciled) return reconciled;
      }
      return {
        hostId: entry.hostId,
        hostName: entry.hostName,
        kind: 'handoff_failed',
        summary: entry.detail?.trim() || 'could not start update',
      };
    }

    if (entry.handoff === 'already_current') {
      return {
        hostId: entry.hostId,
        hostName: entry.hostName,
        kind: 'updated',
        summary: 'already current',
      };
    }

    // `handed_off` — reconcile against the gateway's live durable state.
    const liveOutcome = describeLiveJob();
    if (liveOutcome) return liveOutcome;

    if (liveOnline && bp?.state === 'current') {
      const ver = bp.version?.trim();
      return {
        hostId: entry.hostId,
        hostName: entry.hostName,
        kind: 'updated',
        summary: ver ? `updated (v${ver.replace(/^[vV]/, '')})` : 'updated',
      };
    }

    const elapsed = Math.max(0, nowSecs - batch.startedAtSecs);
    if (!liveOnline && elapsed <= HANDOFF_RECONNECT_GRACE_SECS) {
      return {
        hostId: entry.hostId,
        hostName: entry.hostName,
        kind: 'waiting',
        summary: 'restarting and reconnecting…',
      };
    }
    if (elapsed <= HANDOFF_RECONNECT_GRACE_SECS) {
      return {
        hostId: entry.hostId,
        hostName: entry.hostName,
        kind: 'waiting',
        summary: 'waiting to finish updating…',
      };
    }
    return {
      hostId: entry.hostId,
      hostName: entry.hostName,
      kind: 'handoff_failed',
      summary: liveOnline
        ? 'still behind after update hand-off'
        : 'offline after update hand-off',
    };
  });
}

/** How long a notice that everything went well stays before it clears by itself. */
export const BRIDGE_SUCCESS_NOTICE_SECS = 10 * 60;

/** When the last gateway of the batch finished (epoch seconds); null while one is left to follow or fix. */
export function bridgeUpdateBatchDoneAt(
  batch: CompanionGatewayUpdateBatch | null | undefined,
  hostStates: readonly HostHealthStatus[] | null | undefined,
): number | null {
  const outcomes = evaluateBridgeUpdateBatch(batch, hostStates);
  if (!batch || outcomes.length === 0 || outcomes.some((o) => o.kind !== 'updated')) return null;
  const batchIds = new Set(outcomes.map((o) => o.hostId));
  const finished = (hostStates ?? [])
    .filter((h) => batchIds.has(h.hostId))
    .map((h) => h.bridgePlugin?.updateState?.updatedAt ?? 0);
  return Math.max(batch.startedAtSecs, ...finished);
}

/** Connected hosts whose bridge plugin currently has an active update job (waiting, restarting, etc.). */
export function activeBridgeUpdateHosts(
  hostStates: readonly HostHealthStatus[] | null | undefined,
): HostHealthStatus[] {
  if (!hostStates || hostStates.length === 0) return [];
  return hostStates.filter((h) => {
    if (
      !h.online ||
      h.status === 'connecting' ||
      h.status === 'auth_error' ||
      h.status === 'offline' ||
      h.status === 'error'
    ) {
      return false;
    }
    const status = h.bridgePlugin?.updateState?.status;
    return Boolean(status && ACTIVE_BRIDGE_JOB_STATUSES.has(status));
  });
}

/** What the Gateways entry in Settings says needs a look; null when every plugin is fine. */
export function describeBridgeAttention(
  hostStates: readonly HostHealthStatus[] | null | undefined,
  batch?: CompanionGatewayUpdateBatch | null,
): string | null {
  const kinds = new Set(evaluateBridgeUpdateBatch(batch, hostStates).map((o) => o.kind));
  if (kinds.has('failed_restored') || kinds.has('handoff_failed')) return 'Update failed';
  if (kinds.has('waiting') || activeBridgeUpdateHosts(hostStates).length > 0) return 'Plugin updating';
  return behindBridgeHosts(hostStates).length > 0 ? 'Plugin behind' : null;
}

/**
 * Quiet update signal in the status bar (and Settings -> Status on phones):
 * - After a combined Iris update, shows how each companion gateway went (updated, still waiting,
 *   or failed and put back).
 * - Otherwise, or when that all went well, shows when any connected host runs a bridge plugin
 *   behind this Iris build.
 * - Returns null when all hosts are current and no recent batch needs reporting.
 */
export function describeBridgeUpdate(
  hostStates: readonly HostHealthStatus[] | null | undefined,
  batch?: CompanionGatewayUpdateBatch | null,
  nowSecs?: number,
): StatusSegment | null {
  const outcomes = evaluateBridgeUpdateBatch(batch, hostStates, nowSecs);
  const behind = behindBridgeHosts(hostStates);

  const allUpdated = outcomes.every((o) => o.kind === 'updated');
  // Good news must not hide a gateway that is still behind.
  if (outcomes.length > 0 && !(allUpdated && behind.length > 0)) {
    const failed = outcomes.filter(
      (o) => o.kind === 'failed_restored' || o.kind === 'handoff_failed',
    );
    const waiting = outcomes.filter((o) => o.kind === 'waiting');
    const updated = outcomes.filter((o) => o.kind === 'updated');

    let text: string;
    let tone: SegmentTone;
    if (outcomes.length === 1) {
      const only = outcomes[0];
      if (only.kind === 'failed_restored') {
        text = `Plugin restored · ${only.hostName}`;
        tone = 'danger';
      } else if (only.kind === 'handoff_failed') {
        text = `Plugin update failed · ${only.hostName}`;
        tone = 'danger';
      } else if (only.kind === 'waiting') {
        text = `Plugin waiting · ${only.hostName}`;
        tone = 'warn';
      } else {
        text = `Plugin updated · ${only.hostName}`;
        tone = 'ok';
      }
    } else {
      const parts: string[] = [];
      if (updated.length > 0) parts.push(`${updated.length} updated`);
      if (waiting.length > 0) parts.push(`${waiting.length} waiting`);
      if (failed.length > 0) parts.push(`${failed.length} failed`);
      text =
        updated.length === outcomes.length
          ? `${updated.length} gateways updated`
          : `Gateways: ${parts.join(', ')}`;
      tone = failed.length > 0 ? 'danger' : waiting.length > 0 ? 'warn' : 'ok';
    }

    const lines = ['Gateway bridge plugin updates'];
    for (const o of outcomes) {
      lines.push(`${o.hostName}: ${o.summary}`);
    }
    const batchIds = new Set(outcomes.map((o) => o.hostId));
    const otherBehind = behind.filter((h) => !batchIds.has(h.hostId));
    for (const host of otherBehind) {
      lines.push(`${host.name}: behind`);
    }
    lines.push('Click to open Settings → Gateways.');

    return {
      id: 'bridge-update',
      side: 'right',
      icon: 'update',
      text,
      compactText: '',
      tone,
      action: 'open-hosts',
      label: 'Gateway bridge plugin updates',
      tooltip: lines.join('\n'),
    };
  }

  const active = activeBridgeUpdateHosts(hostStates);
  if (active.length > 0) {
    const anyWaiting = active.some(
      (h) =>
        h.bridgePlugin?.updateState?.status === 'waiting_for_idle' ||
        h.bridgePlugin?.updateState?.status === 'restoring',
    );
    const prefix = anyWaiting ? 'Plugin waiting' : 'Plugin updating';
    const text =
      active.length === 1
        ? `${prefix} · ${active[0].name}`
        : `${prefix} · ${active[0].name} +${active.length - 1}`;
    const lines = ['Gateway bridge plugin update in progress'];
    const activeIds = new Set<string>();
    for (const host of active) {
      activeIds.add(host.hostId);
      const job = host.bridgePlugin!.updateState!;
      const detail =
        job.message?.trim() ||
        (job.status === 'waiting_for_idle'
          ? 'waiting for running work to finish'
          : job.status === 'restarting'
            ? 'restarting gateway…'
            : 'updating…');
      lines.push(`${host.name}: ${detail}`);
    }
    for (const host of behind) {
      if (!activeIds.has(host.hostId)) {
        lines.push(`${host.name}: behind`);
      }
    }
    lines.push('Click to open Settings → Gateways.');
    return {
      id: 'bridge-update',
      side: 'right',
      icon: 'update',
      text,
      compactText: '',
      tone: anyWaiting ? 'warn' : 'dim',
      action: 'open-hosts',
      label: 'Gateway bridge plugin update',
      tooltip: lines.join('\n'),
    };
  }

  if (behind.length === 0) return null;
  const text =
    behind.length === 1
      ? `Plugin behind · ${behind[0].name}`
      : `Plugin behind · ${behind[0].name} +${behind.length - 1}`;
  const lines = ['Gateway bridge plugin behind'];
  for (const host of behind) {
    const bp = host.bridgePlugin!;
    const ver = bp.version?.trim()
      ? bp.version.startsWith('v')
        ? bp.version
        : `v${bp.version}`
      : null;
    const expected = bp.expectedVersion?.trim()
      ? bp.expectedVersion.startsWith('v')
        ? bp.expectedVersion
        : `v${bp.expectedVersion}`
      : null;
    const summary =
      bp.fingerprintMismatch && ver
        ? `${ver} (code differs from this build)`
        : ver
          ? `${ver}${expected ? ` (Iris carries ${expected})` : ''}`
          : `older version${expected ? ` (Iris carries ${expected})` : ''}`;
    const agents =
      bp.behindAgents && bp.behindAgents.length > 0 ? ` on ${bp.behindAgents.join(', ')}` : '';
    lines.push(`${host.name}: ${summary}${agents}`);
  }
  lines.push('Click to check for an Iris update and see these gateways.');
  return {
    id: 'bridge-update',
    side: 'right',
    icon: 'update',
    text,
    compactText: '',
    tone: 'warn',
    action: 'open-update',
    label: 'Gateway bridge plugin update',
    tooltip: lines.join('\n'),
  };
}

// --------------------------------------------------------------------------- items the user hides

/**
 * The items a user can take off the bar (right-click on the bar), with the name the menu
 * shows for each. The update marker is not among them: it is the way to an update.
 * The choice is saved as `ui.statusBarHiddenItems` in the config file. An id that is no
 * longer an item of the bar (`context`, now the ring in the composer) is dropped on read.
 */
export const HIDEABLE_STATUS_ITEMS: ReadonlyArray<{ id: string; label: string; title: string }> = [
  { id: 'cache', label: 'prompt cache', title: 'Prompt cache' },
  { id: 'turn-tokens', label: 'turn tokens', title: 'Turn tokens' },
  { id: 'rate', label: 'tokens per second', title: 'Tokens per second' },
  { id: 'messages', label: 'message count', title: 'Message count' },
  { id: 'gpu', label: 'GPU status', title: 'GPU status' },
  { id: 'account-usage', label: 'account usage', title: 'Account usage' },
  { id: 'behind', label: 'commits behind', title: 'Commits behind' },
  { id: 'hermes-version', label: 'Hermes version', title: 'Hermes version' },
  { id: 'version', label: 'Iris version', title: 'Iris version' },
];

export interface StatusBarItemPrefs {
  hiddenItems: readonly string[];
  showAccountUsage: boolean;
}

/**
 * Whether a hideable status bar item (`HIDEABLE_STATUS_ITEMS`) is shown.
 * Both Settings → Appearance → Status bar and the status bar's right-click menu read this
 * so they always agree on every item, including `account-usage`.
 */
export function isStatusBarItemVisible(id: string, prefs: StatusBarItemPrefs): boolean {
  if (id === 'account-usage') {
    return prefs.showAccountUsage && !prefs.hiddenItems.includes('account-usage');
  }
  return !prefs.hiddenItems.includes(id);
}

/** Ids of the hideable status bar items currently turned off, in bar order. */
export function effectiveHiddenStatusItems(prefs: StatusBarItemPrefs): string[] {
  return HIDEABLE_STATUS_ITEMS.map((item) => item.id).filter(
    (id) => !isStatusBarItemVisible(id, prefs),
  );
}

/**
 * Return the updated saved fields (`statusBarHiddenItems` and `statusBarAccountUsage`) after
 * switching one status bar item on or off, without changing the config format.
 */
export function setStatusBarItemVisible(
  prefs: StatusBarItemPrefs,
  id: string,
  visible: boolean,
): { hiddenItems: string[]; showAccountUsage: boolean } {
  if (id === 'account-usage') {
    return {
      hiddenItems: parseHiddenStatusItems(
        prefs.hiddenItems.filter((item) => item !== 'account-usage'),
      ),
      showAccountUsage: visible,
    };
  }
  const nextHidden = visible
    ? prefs.hiddenItems.filter((item) => item !== id)
    : [...prefs.hiddenItems, id];
  return {
    hiddenItems: parseHiddenStatusItems(nextHidden),
    showAccountUsage: prefs.showAccountUsage,
  };
}

export const DEFAULT_STATUS_BAR_ACCOUNT_USAGE = false;

/** Read the saved status-bar account usage toggle; off unless explicitly `true`. */
export function parseStatusBarAccountUsage(raw: unknown): boolean {
  return raw === true;
}

export interface ProviderUsageSummary {
  provider: string;
  name: string;
  icon: IconId;
  /** 0..100 usage share, or null when no quota percentage is reported. */
  percent: number | null;
  /** Optional non-percentage status label (e.g. `1/2 limited`) when no quota percent is reported. */
  statusLabel?: string | null;
  tooltip: string;
}

/** Map a provider slug to its bundled SVG icon id in `src/assets/lab-icons/`. */
export function providerUsageIcon(provider: string): IconId {
  const slug = provider.trim().toLowerCase();
  if (slug.includes('anthropic') || slug.includes('claude')) return 'claude';
  if (slug.includes('google') || slug.includes('gemini')) return 'gemini';
  if (slug.includes('openai') || slug.includes('codex')) return 'openai';
  if (slug === 'xai' || slug.includes('grok')) return 'grok';
  if (slug.includes('antigravity')) return 'antigravity';
  if (slug.includes('openrouter')) return 'openrouter';
  if (slug.includes('deepseek')) return 'deepseek';
  if (slug.includes('mistral')) return 'mistral';
  if (slug.includes('groq')) return 'groq';
  return hasBrandIcon(slug) ? slug : 'generic';
}

function parsePercentFromDetail(detail: string | null | undefined): number | null {
  if (!detail) return null;
  const match = /\b(\d{1,3})\s*%/.exec(detail);
  if (!match) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : null;
}

/**
 * Summarize provider account pool usage for the optional status bar strip.
 * Degrades cleanly to an empty list when unavailable; never fabricates percentages.
 */
export function summarizeAccountUsage(
  snapshot: AccountPoolSnapshot | null | undefined,
): ProviderUsageSummary[] {
  if (!snapshot || !snapshot.bridgeAvailable || !Array.isArray(snapshot.providers)) return [];
  const items: ProviderUsageSummary[] = [];
  for (const pool of snapshot.providers) {
    if (!pool.accounts || pool.accounts.length === 0) continue;
    const active = pool.accounts.find((a) => a.active) ?? pool.accounts[0];
    const percent = parsePercentFromDetail(active?.statusDetail);
    const depleted = pool.accounts.filter((a) => a.status === 'exhausted' || a.status === 'cooldown').length;
    const statusLabel =
      percent === null && depleted > 0 ? `${depleted}/${pool.accounts.length} limited` : null;
    const totalRequests = pool.accounts.reduce((sum, a) => sum + (a.requestCount ?? 0), 0);
    const headline =
      percent !== null
        ? `${percent}% used`
        : statusLabel ?? (active?.status ?? 'ready');
    const lines = [
      `${pool.name}: ${headline}`,
      active ? `Active: ${active.label}${active.statusDetail ? ` (${active.statusDetail})` : ''}` : null,
      totalRequests > 0 ? `Requests: ${formatExactTokens(totalRequests)}` : null,
    ].filter(Boolean);
    items.push({
      provider: pool.provider,
      name: pool.name,
      icon: providerUsageIcon(pool.provider),
      percent,
      statusLabel,
      tooltip: lines.join('\n'),
    });
  }
  return items;
}

/** Read the saved list: known ids only, each once, in the order of the bar. */
export function parseHiddenStatusItems(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return HIDEABLE_STATUS_ITEMS.map((item) => item.id).filter((id) => raw.includes(id));
}

/** The list after hiding `id`, or showing it again when it is hidden. */
export function toggleHiddenStatusItem(hidden: readonly string[], id: string): string[] {
  const next = hidden.includes(id) ? hidden.filter((item) => item !== id) : [...hidden, id];
  return parseHiddenStatusItems(next);
}

/**
 * The session figures of the bar as text to copy: one `Name: value` line per figure, with
 * the value as the bar shows it at full width. Empty when no session is in view.
 */
export function usageFiguresText(segments: readonly StatusSegment[]): string {
  return segments
    .filter((segment) => segment.side === 'left')
    .map((segment) => `${segment.label}: ${segment.text.trim()}`)
    .join('\n');
}

// --------------------------------------------------------------------------- narrow windows

/**
 * What gives way, in order, when the bar is too narrow for everything. Each step either
 * collapses a segment to its short form or hides it. Steps are applied one at a time until
 * the bar fits. The version itself is never hidden.
 */
export const COLLAPSE_STEPS: ReadonlyArray<readonly [id: string, mode: Exclude<SegmentMode, 'full'>]> = [
  ['version', 'compact'],
  ['hermes-version', 'hidden'],
  ['cache', 'compact'],
  ['messages', 'hidden'],
  ['gpu', 'compact'],
  ['behind', 'hidden'],
  ['rate', 'hidden'],
  ['turn-tokens', 'hidden'],
  ['bridge-update', 'compact'],
  ['update', 'compact'],
  ['cache', 'hidden'],
  ['gpu', 'hidden'],
];

const CHAR_WIDTH_PX = 6.3;
const ICON_WIDTH_PX = 17;
const SEGMENT_PADDING_PX = 14;
const SEGMENT_GAP_PX = 4;
/** Horizontal padding of the bar plus the minimum space kept between the two sides. */
const BAR_RESERVED_PX = 32;

/** Width a segment needs in a mode, from its text length. Deliberately a little generous. */
export function segmentWidth(segment: StatusSegment, mode: SegmentMode): number {
  if (mode === 'hidden') return 0;
  const text = mode === 'compact' ? (segment.compactText ?? segment.text) : segment.text;
  const icon = segment.icon ? ICON_WIDTH_PX : 0;
  return Math.ceil(SEGMENT_PADDING_PX + icon + text.length * CHAR_WIDTH_PX);
}

function totalWidth(segments: StatusSegment[], modes: Record<string, SegmentMode>): number {
  let total = BAR_RESERVED_PX;
  let shown = 0;
  for (const segment of segments) {
    const mode = modes[segment.id] ?? 'full';
    if (mode === 'hidden') continue;
    total += segmentWidth(segment, mode);
    shown += 1;
  }
  return total + Math.max(0, shown - 1) * SEGMENT_GAP_PX;
}

/**
 * The mode of every segment for a bar of `availableWidth` pixels. Applies `COLLAPSE_STEPS` in
 * order until the segments fit. A step for a segment that is absent, or that has no collapsed
 * form, is skipped.
 */
export function resolveSegmentModes(
  segments: StatusSegment[],
  availableWidth: number,
): Record<string, SegmentMode> {
  const modes: Record<string, SegmentMode> = {};
  for (const segment of segments) modes[segment.id] = 'full';
  if (!Number.isFinite(availableWidth) || availableWidth <= 0) return modes;

  const byId = new Map(segments.map((segment) => [segment.id, segment]));
  for (const [id, mode] of COLLAPSE_STEPS) {
    if (totalWidth(segments, modes) <= availableWidth) break;
    const segment = byId.get(id);
    if (!segment || modes[id] === 'hidden') continue;
    if (mode === 'compact' && segment.compactText === null) continue;
    modes[id] = mode;
  }
  return modes;
}

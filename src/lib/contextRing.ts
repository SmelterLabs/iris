import {
  BRIDGE_PLUGIN,
  contextPercent,
  contextTone,
  formatCompactTokens,
  formatExactTokens,
  type SessionMetricsView,
} from './statusBar';
import { buildHistoryTurns, type Turn } from './transcript';
import type { ContextHistory } from './types';

/**
 * The context ring beside the composer's Send button, and the Clear context action it opens.
 *
 * The ring draws the same figures as the status bar's context segment, from the same
 * `SessionMetricsView` that `App.svelte` already holds for the session in view: it starts no
 * request and no timer of its own. The colour thresholds are the status bar's
 * (`CONTEXT_WARN_PERCENT`, `CONTEXT_DANGER_PERCENT`).
 *
 * Rule shared with the status bar: a figure that is not known is not drawn as zero.
 */

export type ContextRingTone = 'calm' | 'warn' | 'danger' | 'unknown';

export interface ContextRingView {
  /** False while the size of the context is not known: the ring is drawn empty and muted. */
  known: boolean;
  /** 0–100, how much of the outline is drawn. Null when not known. */
  percent: number | null;
  tone: ContextRingTone;
  /** `38%`, or `~38%` when either side of the figure is an estimate. Null when not known. */
  percentText: string | null;
  /** `76.8k of 400k`. Null when not known. */
  tokensText: string | null;
  /** The tooltip: one or two short lines. */
  tooltip: string;
  /** The accessible name of the ring button; carries what the tooltip says. */
  label: string;
  /** Lines of the popover under the headline figure. */
  details: string[];
}

function unknownRing(reason: string): ContextRingView {
  return {
    known: false,
    percent: null,
    tone: 'unknown',
    percentText: null,
    tokensText: null,
    tooltip: `Context window: not known yet\n${reason}`,
    label: `Context window: not known yet. ${reason.replace(/\n/g, ' ')}`,
    details: [reason],
  };
}

export function describeContextRing(metrics: SessionMetricsView | null): ContextRingView {
  if (!metrics) return unknownRing('Known after the next turn in this session.');
  if (!metrics.bridgeAvailable) {
    return unknownRing(
      `Not reported by this gateway.\nInstall the optional ${BRIDGE_PLUGIN} plugin on the gateway to see it.`,
    );
  }
  const context = metrics.context;
  const percent = context ? contextPercent(context.used, context.max) : null;
  if (!context || percent === null) return unknownRing('Known after the next turn in this session.');

  const approx = context.estimated || context.maxDefaulted ? '~' : '';
  const percentText = `${approx}${percent}%`;
  const tokensText = `${context.estimated ? '~' : ''}${formatCompactTokens(context.used)} of ${formatCompactTokens(context.max)}`;
  const tone = contextTone(percent);
  const details = [
    `${context.estimated ? '~' : ''}${formatExactTokens(context.used)} of ${formatExactTokens(context.max)} tokens`,
    context.estimated ? 'The size is the gateway’s estimate.' : null,
    context.maxDefaulted ? 'The limit is the gateway’s default for a model with no declared window.' : null,
    context.compressions > 0
      ? `Compressed ${context.compressions} time${context.compressions === 1 ? '' : 's'}.`
      : null,
    tone === 'danger'
      ? 'Nearly full: clear the context or start a new session soon.'
      : tone === 'warn'
        ? 'Getting full.'
        : null,
  ].filter((line): line is string => Boolean(line));

  return {
    known: true,
    percent,
    tone: tone === 'danger' ? 'danger' : tone === 'warn' ? 'warn' : 'calm',
    percentText,
    tokensText,
    tooltip: `Context window: ${percentText} used\n${tokensText} tokens`,
    label: `Context window: ${percentText} used, ${tokensText} tokens`,
    details,
  };
}

/** Below this width of the chat stage the ring gives its place to the composer's controls. */
export const RING_MIN_STAGE_WIDTH = 420;

/** Whether the composer row has room for the ring. An unmeasured stage (0) counts as wide. */
export function ringFitsStage(stageWidth: number): boolean {
  return !(Number.isFinite(stageWidth) && stageWidth > 0 && stageWidth < RING_MIN_STAGE_WIDTH);
}

// --------------------------------------------------------------------------- clear context

/** Whether **Clear context** can run for the session in view, and why not when it cannot. */
export interface ClearContextState {
  available: boolean;
  /** One sentence for the disabled control; null when available. */
  reason: string | null;
}

const UNSUPPORTED_REASONS: Record<string, string> = {
  not_session_connection:
    'Clearing context needs a gateway on this computer that Iris reaches over the session connection.',
  plugin_missing: `Install or update the optional ${BRIDGE_PLUGIN} plugin on the gateway to clear context.`,
  not_resettable:
    'The gateway cannot clear the context of a session created over the HTTP API. Start a new session instead.',
  store_unavailable: 'The gateway could not read this session’s history. Reload the transcript and try again.',
};

export interface ClearContextInput {
  /** A new session that has not sent its first message. */
  localOnly: boolean;
  /** A turn is running or being sent in this session. */
  running: boolean;
  /** What the gateway said about this session; null while it has not answered. */
  history: ContextHistory | null;
  /** The read of `history` failed. */
  historyFailed?: boolean;
}

export function describeClearContext(input: ClearContextInput): ClearContextState {
  const no = (reason: string): ClearContextState => ({ available: false, reason });
  if (input.localOnly) return no('Nothing to clear: this session has not sent a message yet.');
  if (input.historyFailed) return no(UNSUPPORTED_REASONS.store_unavailable);
  if (!input.history) return no('Checking whether this gateway can clear context…');
  if (!input.history.supported) {
    return no(
      UNSUPPORTED_REASONS[input.history.reason ?? ''] ??
        'This gateway cannot clear the context of this session. Start a new session instead.',
    );
  }
  if (input.running) return no('Wait for the running turn to finish, then clear the context.');
  return { available: true, reason: null };
}

/** The text of the confirmation dialog, in one place for the three ways to reach it. */
export const CLEAR_CONTEXT_CONFIRM = {
  title: 'Clear context?',
  detail:
    'The earlier messages stay in the transcript above a “Context cleared” line, but they are no longer sent to the model. The title, project, agent, model and pin are kept. This cannot be undone.',
  confirmLabel: 'Clear context',
} as const;

/** `Context cleared · 14:32`, or without a time when the gateway did not record one. */
export function clearedDividerLabel(clearedAtSeconds: number | null | undefined): string {
  if (typeof clearedAtSeconds !== 'number' || !Number.isFinite(clearedAtSeconds) || clearedAtSeconds <= 0) {
    return 'Context cleared';
  }
  const at = new Date(clearedAtSeconds * 1000);
  const sameDay = at.toDateString() === new Date().toDateString();
  const time = at.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
  const day = at.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  return `Context cleared · ${sameDay ? time : `${day}, ${time}`}`;
}

// --------------------------------------------------------------------------- earlier messages

/** The turns from before each clear, ready to be drawn above the current transcript. */
export interface EarlierTranscript {
  /** Oldest first. */
  turns: Turn[];
  /** The last turn of each cleared stretch, with when it was cleared: the divider follows it. */
  dividerAfter: Map<string, number | null>;
  /** Ids of `turns`: these are read-only (no fork point, no rewind). */
  ids: Set<string>;
  /** Older cleared messages exist that are not shown. */
  truncated: boolean;
}

const NO_EARLIER: EarlierTranscript = {
  turns: [],
  dividerAfter: new Map(),
  ids: new Set(),
  truncated: false,
};

/**
 * Turns the gateway's cleared stretches into turns. A turn that is also in the current
 * transcript (`currentIds`) is left out: just after a clear the two reads can overlap for a
 * moment, and a turn must never be drawn twice.
 */
export function buildEarlierTranscript(
  history: ContextHistory | null,
  currentIds: ReadonlySet<string> = new Set(),
): EarlierTranscript {
  if (!history || !history.supported || history.segments.length === 0) return NO_EARLIER;
  const turns: Turn[] = [];
  const dividerAfter = new Map<string, number | null>();
  const ids = new Set<string>();
  for (const segment of history.segments) {
    let last: Turn | null = null;
    for (const turn of buildHistoryTurns(segment.messages)) {
      if (currentIds.has(turn.id) || ids.has(turn.id)) continue;
      ids.add(turn.id);
      turns.push(turn);
      last = turn;
    }
    if (last) dividerAfter.set(last.id, segment.clearedAt);
  }
  if (turns.length === 0) return NO_EARLIER;
  return { turns, dividerAfter, ids, truncated: history.truncated };
}

import { modelDisplayName } from './modelDisplay';
import {
  BRIDGE_PLUGIN,
  formatCompactTokens,
  formatExactTokens,
  tokenBreakdownLine,
  type SessionMetricsView,
} from './statusBar';
import type { RunUsage } from './types';

/**
 * What the composer's context ring shows, as plain functions with no Svelte or DOM dependency.
 *
 * The ring reads the session figures Iris already holds (the bridge plugin's metrics and the
 * last turn's usage from the run stream); it starts no request of its own. A figure that is
 * not known is an empty ring that says why, never a zero and never another session's value.
 */

/** From this share of the window the ring is amber. */
export const CONTEXT_AMBER_PERCENT = 50;
/** From this share of the window the ring is red. */
export const CONTEXT_RED_PERCENT = 80;

export type ContextLevel = 'ok' | 'warn' | 'danger' | 'unknown';

/** Whole percent of the context window in use, 0–100; null when either figure is unusable. */
export function contextPercent(used: number, max: number): number | null {
  if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0 || used < 0) return null;
  return Math.max(0, Math.min(100, Math.round((used / max) * 100)));
}

export function contextLevel(percent: number | null): ContextLevel {
  if (percent === null) return 'unknown';
  if (percent >= CONTEXT_RED_PERCENT) return 'danger';
  if (percent >= CONTEXT_AMBER_PERCENT) return 'warn';
  return 'ok';
}

export interface ContextUsageInput {
  metrics: SessionMetricsView | null;
  /** Token totals of the last turn from the gateway's own run stream; works without the plugin. */
  lastUsage: RunUsage | null;
  /** The model the session is set to. */
  sessionModel: string | null;
}

export interface ContextUsageRow {
  label: string;
  value: string;
  /** Exact figures behind a shortened value. */
  exact?: string;
}

export interface ContextUsageView {
  level: ContextLevel;
  /** 0–100: how much of the ring is drawn. Null: an empty ring, the usage is not known. */
  percent: number | null;
  /** `38% used`, or the sentence that says the usage is not known. */
  headline: string;
  rows: ContextUsageRow[];
  notes: string[];
  /** The ring's accessible name: the percent and the token figures in one sentence. */
  accessibleName: string;
  /** One line for "Copy usage figures": `38% (76.8k of 400k tokens)`, or a dash. */
  summary: string;
}

export const CONTEXT_UNAVAILABLE = 'Usage is not available yet';

function modelName(model: string | null | undefined): string | null {
  const id = model?.trim();
  return id ? modelDisplayName(id) || id : null;
}

export function describeContextUsage(input: ContextUsageInput): ContextUsageView {
  const { metrics, lastUsage, sessionModel } = input;
  const breakdown = tokenBreakdownLine(metrics, lastUsage);
  const setTo = modelName(sessionModel);

  const unavailable = (reason: string): ContextUsageView => {
    const model = modelName(metrics?.model) ?? setTo;
    return {
      level: 'unknown',
      percent: null,
      headline: CONTEXT_UNAVAILABLE,
      rows: model ? [{ label: 'Model', value: model }] : [],
      notes: [reason, breakdown].filter((line): line is string => Boolean(line)),
      accessibleName: `Context window: usage is not available yet. ${reason}`,
      summary: '—',
    };
  };

  if (!metrics) {
    return unavailable('Shown once the gateway reports this session’s context size, after its next reply.');
  }
  if (!metrics.bridgeAvailable) {
    return unavailable(
      `This gateway does not report context usage. Install the optional ${BRIDGE_PLUGIN} plugin on the gateway to see it.`,
    );
  }
  const context = metrics.context;
  const percent = context ? contextPercent(context.used, context.max) : null;
  if (!context || percent === null) {
    return unavailable('Known after the next turn in this session.');
  }

  // The percent is approximate when either side of it is: an estimated size, or a window nobody declared.
  const approx = context.estimated || context.maxDefaulted ? '~' : '';
  const sizeApprox = context.estimated ? '~' : '';
  const over = context.used > context.max;
  // Above the limit the ring is full and the number says by how much.
  const shownPercent = over ? Math.round((context.used / context.max) * 100) : percent;
  const percentText = `${approx}${shownPercent}%`;
  const used = `${sizeApprox}${formatCompactTokens(context.used)}`;
  const max = formatCompactTokens(context.max);
  const remaining = over
    ? `none, ${formatCompactTokens(context.used - context.max)} over`
    : `${sizeApprox}${formatCompactTokens(context.max - context.used)}`;

  const servedBy = modelName(metrics.model);
  const model = servedBy ?? setTo;
  const rows: ContextUsageRow[] = [
    {
      label: 'In context',
      value: `${used} of ${max} tokens`,
      exact: `${sizeApprox}${formatExactTokens(context.used)} of ${formatExactTokens(context.max)} tokens`,
    },
    {
      label: 'Remaining',
      value: over ? remaining : `${remaining} tokens`,
      exact: over ? undefined : `${sizeApprox}${formatExactTokens(context.max - context.used)} tokens`,
    },
  ];
  if (model) rows.push({ label: 'Window of', value: model });

  const notes = [
    servedBy && setTo && servedBy !== setTo
      ? `This session is set to ${setTo}. The figures are from ${servedBy}, which served the last turn, and update after the next one.`
      : null,
    context.estimated
      ? 'The size is the gateway’s estimate: the provider reported no token count for this request.'
      : null,
    context.maxDefaulted
      ? 'No context window is declared for this model, so the limit is the gateway’s default.'
      : null,
    over ? 'The provider counted more tokens than this limit.' : null,
    metrics.source === 'live' ? 'Updating during this turn.' : null,
    context.compressions > 0
      ? `Compressed ${context.compressions} time${context.compressions === 1 ? '' : 's'}.`
      : null,
    breakdown,
  ].filter((line): line is string => Boolean(line));

  return {
    level: contextLevel(percent),
    percent,
    headline: `${percentText} used`,
    rows,
    notes,
    accessibleName: `Context window: ${percentText} used, ${used} of ${max} tokens, ${
      over ? remaining : `${remaining} remaining`
    }${model ? `, ${model}` : ''}`,
    summary: `${percentText} (${used} of ${max} tokens)`,
  };
}

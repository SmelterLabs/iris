/**
 * Pure helpers for sidebar session-row activity marks (running sub-agents and background
 * tasks) and their floating hover tooltips.
 *
 * Kept free of Svelte and DOM imports so aggregation, pluralization, and viewport clamping
 * are straightforward to unit test.
 */
import { clampPopupPosition } from './menuKeys';
import { modelTint, type ModelTintId } from './modelTint';
import { isSubagentActive, type SessionSubagentRoster } from './subagents';
import { subagentModelName } from './subagentView';

export interface SubagentModelBreakdown {
  /** Human-readable model name (or `Sub-agent` when the worker reported no model). */
  name: string;
  /** Number of active (`queued` or `running`) workers on this model. */
  count: number;
  /** Model lab tint id used for the tooltip's color dot (`--model-tint-<id>-halo`). */
  tintId: ModelTintId;
}

export interface SidebarSubagentSummary {
  /** Total active (`queued` or `running`) sub-agents for the session. */
  total: number;
  /** Per-model breakdown ordered by descending count, then model name. */
  models: SubagentModelBreakdown[];
}

/**
 * Summarize the currently active (`queued` or `running`) sub-agents in a session roster.
 * Returns `null` when no workers are active so idle sessions carry no indicator.
 */
export function summarizeActiveSubagents(
  roster: SessionSubagentRoster | null | undefined,
): SidebarSubagentSummary | null {
  if (!roster || roster.items.length === 0) return null;

  const grouped = new Map<string, SubagentModelBreakdown>();
  let total = 0;

  for (const item of roster.items) {
    if (!isSubagentActive(item.status)) continue;
    total += 1;
    const name = subagentModelName(item);
    const tintId = modelTint(item.model, { provider: item.provider }).id;
    const key = `${tintId}::${name}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      grouped.set(key, { name, count: 1, tintId });
    }
  }

  if (total === 0) return null;

  const models = Array.from(grouped.values()).sort(
    (a, b) => b.count - a.count || a.name.localeCompare(b.name),
  );
  return { total, models };
}

/** Accessible label and tooltip header for a session's active background tasks (`>_`). */
export function formatBackgroundTasksLabel(count: number): string | null {
  if (!Number.isFinite(count) || count <= 0) return null;
  return count === 1 ? 'Background task running' : `${count} background tasks running`;
}

/** Accessible label and tooltip header for a session's active sub-agents. */
export function formatSubagentsLabel(
  summary: SidebarSubagentSummary | null | undefined,
): string | null {
  if (!summary || summary.total <= 0) return null;
  return summary.total === 1 ? '1 subagent running' : `${summary.total} subagents running`;
}

/** Plain-text line included in the session row button's native title tooltip. */
export function formatSubagentsPlainSummary(
  summary: SidebarSubagentSummary | null | undefined,
): string | null {
  const header = formatSubagentsLabel(summary);
  if (!header || !summary) return null;
  if (summary.models.length === 0) return header;
  const breakdown = summary.models.map((m) => `${m.count} × ${m.name}`).join(', ');
  return `${header} (${breakdown})`;
}

export interface RectBox {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/**
 * Place a floating sidebar tooltip centered above its trigger, flipping below if there is
 * not enough space above, and clamping inside the viewport so it never clips at the sidebar
 * or window edge.
 */
export function placeSidebarTooltip(
  anchor: RectBox,
  tipSize: { width: number; height: number },
  viewport: { width: number; height: number },
  gap = 7,
  margin = 10,
): { x: number; y: number } {
  const preferredX = anchor.left + anchor.width / 2 - tipSize.width / 2;
  const aboveY = anchor.top - tipSize.height - gap;
  const preferredY = aboveY >= margin ? aboveY : anchor.bottom + gap;
  return clampPopupPosition({ x: preferredX, y: preferredY }, tipSize, viewport, margin);
}

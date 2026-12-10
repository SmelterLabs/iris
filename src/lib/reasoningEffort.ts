/**
 * Reasoning effort: the levels the model picker offers, the level used when none was chosen,
 * and the levels remembered per session. Plain TypeScript, no Svelte or DOM dependency.
 *
 * There is no "leave it to the gateway" choice. Wherever the control applies a level is always
 * in effect, and a stored value without one (written before that rule, or damaged) reads as
 * the default level.
 */

export type ReasoningEffort = 'none' | 'low' | 'medium' | 'high';

/** The levels in the order the picker shows them. `value` is what the gateway receives. */
export const REASONING_EFFORT_LEVELS: ReadonlyArray<{ value: ReasoningEffort; label: string }> = [
  { value: 'none', label: 'Off' },
  { value: 'low', label: 'Low' },
  { value: 'medium', label: 'Med' },
  { value: 'high', label: 'High' },
];

/** The level in effect while nothing else was chosen. */
export const DEFAULT_REASONING_EFFORT: ReasoningEffort = 'medium';

/** The level a stored or reported value names, or nothing when it names none. */
export function parseReasoningEffort(value: unknown): ReasoningEffort | undefined {
  if (typeof value !== 'string') return undefined;
  const wanted = value.trim().toLowerCase();
  return REASONING_EFFORT_LEVELS.find((lvl) => lvl.value === wanted)?.value;
}

/** The level to show and send: the one named, else the default. */
export function resolveReasoningEffort(value: unknown): ReasoningEffort {
  return parseReasoningEffort(value) ?? DEFAULT_REASONING_EFFORT;
}

/** Levels chosen for sessions on a gateway, keyed by session key (`<agentId>:<sessionId>`). */
export type SessionEfforts = Record<string, ReasoningEffort>;

/** Beyond this many remembered sessions the ones chosen longest ago are dropped. */
export const SESSION_EFFORT_LIMIT = 500;

/**
 * Remember the level chosen for a session. Only levels other than the default are kept, since
 * a session without an entry reads as the default anyway. Returns the same object when nothing
 * changed.
 */
export function rememberSessionEffort(
  efforts: SessionEfforts,
  key: string,
  effort: unknown,
): SessionEfforts {
  const level = resolveReasoningEffort(effort);
  if (level === DEFAULT_REASONING_EFFORT) return forgetSessionEffort(efforts, key);
  const keys = Object.keys(efforts);
  if (efforts[key] === level && keys[keys.length - 1] === key) return efforts;
  // Re-inserted last, so the entry counts as the most recent choice.
  const next: SessionEfforts = {};
  for (const k of keys) if (k !== key) next[k] = efforts[k];
  next[key] = level;
  const overflow = Object.keys(next).length - SESSION_EFFORT_LIMIT;
  if (overflow > 0) for (const k of Object.keys(next).slice(0, overflow)) delete next[k];
  return next;
}

/** Drop the level remembered for a session. Returns the same object when there was none. */
export function forgetSessionEffort(efforts: SessionEfforts, key: string): SessionEfforts {
  if (!(key in efforts)) return efforts;
  const next = { ...efforts };
  delete next[key];
  return next;
}

/** Read stored session levels defensively: entries that name no level are dropped. */
export function parseSessionEfforts(raw: unknown): SessionEfforts {
  const efforts: SessionEfforts = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return efforts;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const level = parseReasoningEffort(value);
    if (key && level && level !== DEFAULT_REASONING_EFFORT) efforts[key] = level;
  }
  const keys = Object.keys(efforts);
  for (const k of keys.slice(0, Math.max(0, keys.length - SESSION_EFFORT_LIMIT))) delete efforts[k];
  return efforts;
}

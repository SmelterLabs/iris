/**
 * Which chat sessions have the Sandbox tab open, and what the right rail shows for each.
 *
 * The rail's open state and its tab are one pair for the whole window (`open`, `tab`, saved
 * in the `ui` section of the config file). The Sandbox tab is the exception: it belongs to
 * the session it was opened in. A session "uses" the Sandbox from the moment the tab is
 * opened in it, by the user or for an agent's tool, until the rail is closed in it. While a
 * session uses it and has it in front, the rail is open on the Sandbox tab for that session
 * whatever the window-wide pair says; every other session sees the window-wide pair, which
 * is never open on the Sandbox tab. While the rail is closed, the window-wide tab is the tab
 * used last, and that may be the Sandbox: opening the rail then opens the Sandbox for the
 * session on screen only.
 *
 * A use belongs to whoever opened the tab. One that an agent's tool opened ends by itself, on
 * or off screen: when the agent gives the sandbox back, or when a later reply ends without
 * having used it (`followAgentCalls`, `endReply`). One that the user opened, or took over by
 * choosing the tab or a sandbox in it, ends only when the user closes it.
 *
 * This state lives in memory only: after a restart no session uses the Sandbox.
 *
 * Plain TypeScript with no Svelte or DOM dependency so it can be unit tested. Every function
 * returns a new state and leaves its argument alone.
 */
import type { RightRailTabId } from './rightRail';
import { sandboxForTool, sandboxesReleasedBy } from './sandboxes';
import { isToolResultError } from './transcript';
import type { RunToolCall, SandboxConfig } from './types';

/** The id of the Sandbox tab (see `RIGHT_RAIL_TABS`). */
export const SANDBOX_TAB: RightRailTabId = 'browser';

/** The key used while no chat session is on screen. */
export const NO_SESSION_KEY = '';

export interface SandboxUse {
  /** The sandbox selected in this session; null shows the first configured one. */
  sandboxId: string | null;
  /**
   * Whether the Sandbox tab is the one on screen in this session. False while the user looks
   * at another tab there and the sandbox stays loaded behind it.
   */
  front: boolean;
  /** Who opened it. What the user opened or took over stays theirs and never closes by itself. */
  openedBy: 'agent' | 'user';
  /** The run (reply) in which the session's agent last worked in this sandbox. */
  usedInRun: string | null;
}

export interface RailState {
  /** Window-wide: whether the rail is open on a tab other than Sandbox. Saved. */
  open: boolean;
  /**
   * Window-wide: the tab shown while `open`, never the Sandbox tab then. While the rail is
   * closed, the tab used last, which may be the Sandbox tab. Saved.
   */
  tab: RightRailTabId;
  /** The sessions using the Sandbox, by session key. Not saved. */
  sandboxUses: Readonly<Record<string, SandboxUse>>;
  /** The sandbox chosen most recently in any session: where a session new to it starts. */
  lastSandboxId: string | null;
  /**
   * By session key, the run in which an agent's tool may not open the Sandbox tab (again): it
   * was opened for that run already, or the user closed it during it. Not saved.
   */
  settledRuns: Readonly<Record<string, string>>;
}

/**
 * The state at start-up, from the saved pair. No session uses the Sandbox yet, so a saved
 * Sandbox tab starts with the rail closed; opening the rail then opens the Sandbox for the
 * session on screen.
 */
export function initialRailState(open: boolean, tab: RightRailTabId): RailState {
  return {
    open: open && tab !== SANDBOX_TAB,
    tab,
    sandboxUses: {},
    lastSandboxId: null,
    settledRuns: {},
  };
}

/** What the rail shows while the session with this key is on screen. */
export function shownRail(state: RailState, key: string): { open: boolean; tab: RightRailTabId } {
  if (state.sandboxUses[key]?.front) return { open: true, tab: SANDBOX_TAB };
  return { open: state.open, tab: state.tab };
}

/** Whether the session uses the Sandbox. When it does not, the Sandbox must not be loaded. */
export function usesSandbox(state: RailState, key: string): boolean {
  return key in state.sandboxUses;
}

/** The sandbox selected in the session, or null when it has none of its own. */
export function selectedSandboxId(state: RailState, key: string): string | null {
  return state.sandboxUses[key]?.sandboxId ?? null;
}

function without<T>(
  record: Readonly<Record<string, T>>,
  drop: (key: string, value: T) => boolean,
): Readonly<Record<string, T>> {
  const entries = Object.entries(record);
  const kept = entries.filter(([key, value]) => !drop(key, value));
  return kept.length === entries.length ? record : Object.fromEntries(kept);
}

/** The state with this session's use replaced. */
function withUse(state: RailState, key: string, use: SandboxUse): RailState {
  return { ...state, sandboxUses: { ...state.sandboxUses, [key]: use } };
}

/**
 * Open or close the rail while the session with this key is on screen; `tab` null keeps the
 * tab shown now.
 *
 * - Closing closes the rail for the window, remembers the tab that was on screen as the one
 *   used last, and ends this session's use of the Sandbox. It also ends the use of every
 *   session that had the Sandbox behind another tab: with the rail closed those sessions
 *   show nothing, so nothing of theirs is left open.
 * - Opening the Sandbox tab makes this session use it. A rail that is open on another tab
 *   stays so for the other sessions; a closed one stays closed for them.
 * - Opening any other tab sets the window-wide pair, and puts this session's sandbox, if it
 *   has one, behind that tab.
 *
 * `by` says who opens the Sandbox tab. The user choosing it makes it theirs, also when an
 * agent had opened it; an agent never takes it back.
 */
export function setRail(
  state: RailState,
  key: string,
  open: boolean,
  tab: RightRailTabId | null = null,
  by: SandboxUse['openedBy'] = 'user',
): RailState {
  if (!open) {
    return {
      ...state,
      open: false,
      tab: shownRail(state, key).tab,
      sandboxUses: without(state.sandboxUses, (other, use) => other === key || !use.front),
    };
  }
  const nextTab = tab ?? shownRail(state, key).tab;
  const use = state.sandboxUses[key];
  if (nextTab === SANDBOX_TAB) {
    const openedBy = by === 'user' ? by : (use?.openedBy ?? by);
    if (use?.front) return use.openedBy === openedBy ? state : withUse(state, key, { ...use, openedBy });
    // The tab used last is the user's: the rail toggle must not bring back what an agent opened.
    const last = state.open || by === 'agent' ? state.tab : SANDBOX_TAB;
    return withUse({ ...state, tab: last }, key, {
      sandboxId: use?.sandboxId ?? state.lastSandboxId,
      front: true,
      openedBy,
      usedInRun: use?.usedInRun ?? null,
    });
  }
  return {
    ...state,
    open: true,
    tab: nextTab,
    sandboxUses: use?.front
      ? { ...state.sandboxUses, [key]: { ...use, front: false } }
      : state.sandboxUses,
  };
}

/** Record the sandbox the user chose in a session that uses the Sandbox. The tab is theirs now. */
export function selectSandbox(state: RailState, key: string, sandboxId: string): RailState {
  const use = state.sandboxUses[key];
  const chosen = { ...state, lastSandboxId: sandboxId };
  return use ? withUse(chosen, key, { ...use, sandboxId, openedBy: 'user' }) : chosen;
}

/**
 * The user closed the Sandbox tab of a session: with the whole rail (`rail`), or only that tab
 * or its pane. During a reply (`runId`) no tool of that reply opens it again.
 */
export function closeSandboxByHand(
  state: RailState,
  key: string,
  runId: string | null,
  rail = false,
): RailState {
  const closed = rail ? setRail(state, key, false) : state;
  if (!(key in state.sandboxUses)) return closed;
  return {
    ...closed,
    sandboxUses: without(closed.sandboxUses, (other) => other === key),
    settledRuns: runId ? { ...closed.settledRuns, [key]: runId } : closed.settledRuns,
  };
}

// --- What the session's agent does ----------------------------------------------------------

/** One thing an agent did to the configured sandboxes. */
export type SandboxCall =
  | { kind: 'use'; sandboxId: string }
  | { kind: 'release'; sandboxIds: string[] };

/**
 * What changed between two states of a run's tool calls: a call that works in a sandbox counts
 * when it starts, a call that gives one back when it has succeeded. Some connections report a
 * failed call as finished, so the result is read as well.
 */
export function sandboxCallsBetween(
  sandboxes: readonly SandboxConfig[],
  before: readonly RunToolCall[],
  after: readonly RunToolCall[],
): SandboxCall[] {
  if (before === after || sandboxes.length === 0) return [];
  const calls: SandboxCall[] = [];
  after.forEach((call, index) => {
    const was = before[index];
    if (was === call) return;
    if (!was) {
      const sandbox = sandboxForTool(sandboxes, call.tool, call.preview);
      if (sandbox) calls.push({ kind: 'use', sandboxId: sandbox.id });
    }
    if (call.status !== 'completed' || was?.status === 'completed') return;
    if (isToolResultError(call.resultPreview)) return;
    const released = sandboxesReleasedBy(sandboxes, call.tool, call.preview);
    if (released.length > 0) {
      calls.push({ kind: 'release', sandboxIds: released.map((sandbox) => sandbox.id) });
    }
  });
  return calls;
}

/**
 * End the use an agent opened: the session shows the window-wide pair again, which is left as
 * it is. A sandbox behind another tab is only unloaded. A use of the user's stays.
 */
function endAgentUse(state: RailState, key: string): RailState {
  if (state.sandboxUses[key]?.openedBy !== 'agent') return state;
  return { ...state, sandboxUses: without(state.sandboxUses, (other) => other === key) };
}

/**
 * Follow what the agent of a session did during a run. `show` is the sandbox the tab was
 * opened on, for a tab that is mounted already.
 *
 * - Working in a sandbox opens the tab, only with the session on screen and once per run, so
 *   that a tab the user closed stays closed.
 * - Giving back the sandbox the agent's tab shows ends that use, on screen or not. The next
 *   work in a sandbox may then open the tab again in the same run.
 */
export function followAgentCalls(
  state: RailState,
  key: string,
  runId: string,
  onScreen: boolean,
  calls: readonly SandboxCall[],
): { state: RailState; show: string | null } {
  let next = state;
  let show: string | null = null;
  for (const call of calls) {
    const use = next.sandboxUses[key];
    if (call.kind === 'release') {
      if (use?.openedBy !== 'agent' || !use.sandboxId || !call.sandboxIds.includes(use.sandboxId)) continue;
      next = endAgentUse(next, key);
      next = { ...next, settledRuns: without(next.settledRuns, (other) => other === key) };
      show = null;
    } else if (onScreen && next.settledRuns[key] !== runId) {
      const opened = setRail(next, key, true, SANDBOX_TAB, 'agent');
      next = withUse(
        {
          ...opened,
          lastSandboxId: call.sandboxId,
          settledRuns: { ...opened.settledRuns, [key]: runId },
        },
        key,
        { ...opened.sandboxUses[key], sandboxId: call.sandboxId, usedInRun: runId },
      );
      show = call.sandboxId;
    } else if (use?.sandboxId === call.sandboxId && use.usedInRun !== runId) {
      next = withUse(next, key, { ...use, usedInRun: runId });
    }
  }
  return { state: next, show };
}

/**
 * A reply ended, and Iris saw all of it. When it did not use the sandbox an agent had opened
 * in an earlier reply, that agent is done with it without having given it back. The reply that
 * used the sandbox leaves it open: the user may have to do something there.
 */
export function endReply(state: RailState, key: string, runId: string): RailState {
  return state.sandboxUses[key]?.usedInRun === runId ? state : endAgentUse(state, key);
}

/** A session got a new key (a draft that was sent, or moved to another agent). */
export function moveSandboxUse(state: RailState, oldKey: string, newKey: string): RailState {
  if (oldKey === newKey) return state;
  const use = state.sandboxUses[oldKey];
  const settled = state.settledRuns[oldKey];
  if (!use && !settled) return state;
  const rest = forgetSandboxUse(state, oldKey);
  return {
    ...rest,
    sandboxUses: use ? { ...rest.sandboxUses, [newKey]: use } : rest.sandboxUses,
    settledRuns: settled ? { ...rest.settledRuns, [newKey]: settled } : rest.settledRuns,
  };
}

/** A session is gone (deleted, or a draft discarded). */
export function forgetSandboxUse(state: RailState, key: string): RailState {
  if (!(key in state.sandboxUses) && !(key in state.settledRuns)) return state;
  return {
    ...state,
    sandboxUses: without(state.sandboxUses, (other) => other === key),
    settledRuns: without(state.settledRuns, (other) => other === key),
  };
}

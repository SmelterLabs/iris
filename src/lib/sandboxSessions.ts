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
 * This state lives in memory only: after a restart no session uses the Sandbox.
 *
 * Plain TypeScript with no Svelte or DOM dependency so it can be unit tested. Every function
 * returns a new state and leaves its argument alone.
 */
import type { RightRailTabId } from './rightRail';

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

function without(
  uses: Readonly<Record<string, SandboxUse>>,
  drop: (key: string, use: SandboxUse) => boolean,
): Readonly<Record<string, SandboxUse>> {
  const entries = Object.entries(uses);
  const kept = entries.filter(([key, use]) => !drop(key, use));
  return kept.length === entries.length ? uses : Object.fromEntries(kept);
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
 */
export function setRail(
  state: RailState,
  key: string,
  open: boolean,
  tab: RightRailTabId | null = null,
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
    if (use?.front) return state;
    return {
      ...state,
      tab: state.open ? state.tab : SANDBOX_TAB,
      sandboxUses: {
        ...state.sandboxUses,
        [key]: { sandboxId: use?.sandboxId ?? state.lastSandboxId, front: true },
      },
    };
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

/** Record the sandbox chosen in a session that uses the Sandbox. */
export function selectSandbox(state: RailState, key: string, sandboxId: string): RailState {
  const use = state.sandboxUses[key];
  if (state.lastSandboxId === sandboxId && (!use || use.sandboxId === sandboxId)) return state;
  return {
    ...state,
    lastSandboxId: sandboxId,
    sandboxUses: use
      ? { ...state.sandboxUses, [key]: { ...use, sandboxId } }
      : state.sandboxUses,
  };
}

/** A session got a new key (a draft that was sent, or moved to another agent). */
export function moveSandboxUse(state: RailState, oldKey: string, newKey: string): RailState {
  const use = state.sandboxUses[oldKey];
  if (!use || oldKey === newKey) return state;
  return {
    ...state,
    sandboxUses: { ...without(state.sandboxUses, (key) => key === oldKey), [newKey]: use },
  };
}

/** A session is gone (deleted, or a draft discarded). */
export function forgetSandboxUse(state: RailState, key: string): RailState {
  if (!(key in state.sandboxUses)) return state;
  return { ...state, sandboxUses: without(state.sandboxUses, (other) => other === key) };
}

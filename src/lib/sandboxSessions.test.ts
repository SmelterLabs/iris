import { describe, expect, it } from 'vitest';
import {
  NO_SESSION_KEY,
  SANDBOX_TAB,
  forgetSandboxUse,
  initialRailState,
  moveSandboxUse,
  selectSandbox,
  selectedSandboxId,
  setRail,
  shownRail,
  usesSandbox,
} from './sandboxSessions';

const A = 'agent-alpha:session-a';
const B = 'agent-alpha:session-b';
const closed = () => initialRailState(false, 'artifacts');

describe('initialRailState', () => {
  it('takes the saved open state and tab', () => {
    const state = initialRailState(true, 'files');
    expect(shownRail(state, A)).toEqual({ open: true, tab: 'files' });
    expect(usesSandbox(state, A)).toBe(false);
  });

  it('starts closed when the saved tab is the Sandbox, and opens it for one session only', () => {
    let state = initialRailState(true, SANDBOX_TAB);
    expect(state.open).toBe(false);
    expect(shownRail(state, A).open).toBe(false);
    expect(usesSandbox(state, A)).toBe(false);
    // The toolbar button opens the tab used last: the Sandbox, in the session on screen.
    state = setRail(state, A, true);
    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
    expect(shownRail(state, B).open).toBe(false);
  });
});

describe('the Sandbox tab belongs to the session it was opened in', () => {
  it('is shown in that session only, and again on coming back', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = selectSandbox(state, A, 'sandbox-second');

    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
    expect(usesSandbox(state, A)).toBe(true);

    // Session B never opened it: the rail is closed there and the Sandbox is not loaded.
    expect(shownRail(state, B).open).toBe(false);
    expect(usesSandbox(state, B)).toBe(false);
    // Nothing window-wide was opened.
    expect(state.open).toBe(false);

    // Back in A: the Sandbox tab, with the same sandbox.
    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
    expect(selectedSandboxId(state, A)).toBe('sandbox-second');
  });

  it('leaves the window-wide rail as it was for the other sessions', () => {
    let state = initialRailState(true, 'files');
    state = setRail(state, A, true, SANDBOX_TAB);
    expect(state.open).toBe(true);
    expect(state.tab).toBe('files');
    expect(shownRail(state, B)).toEqual({ open: true, tab: 'files' });
    expect(usesSandbox(state, B)).toBe(false);
  });

  it('starts closed in a new session and with no session on screen', () => {
    const state = setRail(closed(), A, true, SANDBOX_TAB);
    expect(shownRail(state, 'agent-alpha:new-session').open).toBe(false);
    expect(shownRail(state, NO_SESSION_KEY).open).toBe(false);
  });

  it('is cleared by closing the rail in that session', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = setRail(state, A, false);
    expect(usesSandbox(state, A)).toBe(false);
    expect(shownRail(state, A).open).toBe(false);
    expect(selectedSandboxId(state, A)).toBeNull();
  });

  it('is the tab the toolbar button reopens after it was closed, in that session only', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = setRail(state, A, false);
    state = setRail(state, B, true);
    expect(shownRail(state, B)).toEqual({ open: true, tab: SANDBOX_TAB });
    expect(usesSandbox(state, A)).toBe(false);
    expect(shownRail(state, A).open).toBe(false);
  });

  it('is not what the toolbar button reopens when another tab was closed last', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = setRail(state, B, true, 'files');
    state = setRail(state, B, false);
    state = setRail(state, B, true);
    expect(shownRail(state, B)).toEqual({ open: true, tab: 'files' });
    expect(usesSandbox(state, B)).toBe(false);
  });

  it('closes a rail that was open on another tab before the Sandbox was opened', () => {
    let state = initialRailState(true, 'files');
    state = setRail(state, A, true, SANDBOX_TAB);
    state = setRail(state, A, false);
    expect(shownRail(state, A).open).toBe(false);
    expect(shownRail(state, B).open).toBe(false);
  });

  it('can be open in two sessions, each with its own sandbox', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = selectSandbox(state, A, 'sandbox-main');
    state = setRail(state, B, true, SANDBOX_TAB);
    state = selectSandbox(state, B, 'sandbox-second');
    expect(selectedSandboxId(state, A)).toBe('sandbox-main');
    expect(selectedSandboxId(state, B)).toBe('sandbox-second');
    // Closing it in B leaves A alone.
    state = setRail(state, B, false);
    expect(usesSandbox(state, B)).toBe(false);
    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
  });

  it('starts a session new to the Sandbox on the sandbox chosen last', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    expect(selectedSandboxId(state, A)).toBeNull();
    state = selectSandbox(state, A, 'sandbox-second');
    state = setRail(state, B, true, SANDBOX_TAB);
    expect(selectedSandboxId(state, B)).toBe('sandbox-second');
  });
});

describe('other tabs', () => {
  it('stay window-wide', () => {
    let state = setRail(closed(), A, true, 'files');
    expect(shownRail(state, B)).toEqual({ open: true, tab: 'files' });
    state = setRail(state, B, true, 'terminal');
    expect(shownRail(state, A)).toEqual({ open: true, tab: 'terminal' });
    state = setRail(state, A, false);
    expect(shownRail(state, B).open).toBe(false);
    // The button reopens the tab that was closed.
    state = setRail(state, B, true);
    expect(shownRail(state, A)).toEqual({ open: true, tab: 'terminal' });
  });

  it('keep the sandbox loaded behind them in the session that uses it', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = selectSandbox(state, A, 'sandbox-main');
    state = setRail(state, A, true, 'files');
    expect(shownRail(state, A)).toEqual({ open: true, tab: 'files' });
    expect(usesSandbox(state, A)).toBe(true);
    // Another session shows Files as well, without the Sandbox.
    expect(shownRail(state, B)).toEqual({ open: true, tab: 'files' });
    expect(usesSandbox(state, B)).toBe(false);
    // Back on the Sandbox tab in A: the same sandbox.
    state = setRail(state, A, true, SANDBOX_TAB);
    expect(shownRail(state, A).tab).toBe(SANDBOX_TAB);
    expect(selectedSandboxId(state, A)).toBe('sandbox-main');
  });

  it('end a sandbox kept behind them when the rail is closed from another session', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = setRail(state, A, true, 'files');
    state = setRail(state, B, false);
    expect(usesSandbox(state, A)).toBe(false);
    expect(shownRail(state, A).open).toBe(false);
  });

  it('do not end a Sandbox tab that is in front in another session', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = setRail(state, B, true, 'files');
    state = setRail(state, B, false);
    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
  });
});

describe('session keys', () => {
  it('move the Sandbox with a session that gets a new key', () => {
    let state = setRail(closed(), 'agent-alpha:draft-1', true, SANDBOX_TAB);
    state = selectSandbox(state, 'agent-alpha:draft-1', 'sandbox-main');
    state = moveSandboxUse(state, 'agent-alpha:draft-1', A);
    expect(usesSandbox(state, 'agent-alpha:draft-1')).toBe(false);
    expect(shownRail(state, A)).toEqual({ open: true, tab: SANDBOX_TAB });
    expect(selectedSandboxId(state, A)).toBe('sandbox-main');
  });

  it('forget a session that is gone', () => {
    let state = setRail(closed(), A, true, SANDBOX_TAB);
    state = forgetSandboxUse(state, A);
    expect(usesSandbox(state, A)).toBe(false);
    expect(forgetSandboxUse(state, B)).toBe(state);
    expect(moveSandboxUse(state, B, A)).toBe(state);
  });
});

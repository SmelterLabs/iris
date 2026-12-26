import { describe, expect, it } from 'vitest';
import {
  NO_SESSION_KEY,
  SANDBOX_TAB,
  closeSandboxByHand,
  endReply,
  followAgentCalls,
  forgetSandboxUse,
  initialRailState,
  moveSandboxUse,
  sandboxCallsBetween,
  selectSandbox,
  selectedSandboxId,
  setRail,
  shownRail,
  usesSandbox,
  type RailState,
} from './sandboxSessions';
import { applyRunStreamPayload, createInitialRunState, noteMissedPart, sawWholeRun } from './runs';
import type { ActiveRunState, RunToolCall, SandboxConfig } from './types';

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

const DESK: SandboxConfig = {
  id: 'sandbox-desk',
  name: 'Desk',
  url: 'https://sandbox.example.com/',
  displayMode: 'embedded',
  agentTools: ['remote_browser'],
  releaseTools: ['remote_browser_release', 'give back desk'],
};
const OTHER: SandboxConfig = {
  ...DESK,
  id: 'sandbox-other',
  name: 'Other',
  agentTools: ['other_browser'],
  releaseTools: ['other_release'],
};
const LIST = [DESK, OTHER];

/** One session's agent at work, driven by the run events the app gets. */
class Chat {
  run: ActiveRunState | null = null;
  shown: string | null = null;
  onScreen = true;
  private calls = 0;
  constructor(
    public rail: { state: RailState },
    public key = A,
  ) {}

  reply(runId: string) {
    this.run = createInitialRunState({ runId, agentId: 'agent-alpha', sessionId: 'session-a', userText: 'Go on' });
    return this;
  }

  private event(json: Record<string, unknown>) {
    const before = this.run!;
    this.run = applyRunStreamPayload(before, {
      agentId: 'agent-alpha',
      runId: before.runId,
      kind: 'frame',
      frame: { id: null, event: null, data: '', json } as never,
      error: null,
    });
    const calls = sandboxCallsBetween(LIST, before.toolCalls, this.run.toolCalls);
    const followed = followAgentCalls(this.rail.state, this.key, before.runId, this.onScreen, calls);
    this.rail.state = followed.state;
    this.shown = followed.show;
  }

  start(tool: string, preview = ''): string {
    const id = `call-${++this.calls}`;
    this.event({ event: 'tool.start', tool, preview, tool_call_id: id });
    return id;
  }

  finish(id: string, tool: string, end: Record<string, unknown> = {}) {
    this.event({ event: 'tool.complete', tool, tool_call_id: id, preview: '{"ok":true}', ...end });
  }

  call(tool: string, end: Record<string, unknown> = {}, preview = '') {
    this.finish(this.start(tool, preview), tool, end);
    return this;
  }

  use = () => this.call('mcp__desk__remote_browser_click');
  release = (end: Record<string, unknown> = {}) => this.call('mcp__desk__remote_browser_release', end);

  end(event = 'message.complete') {
    this.event({ event });
    this.rail.state = endReply(this.rail.state, this.key, this.run!.runId);
    return this;
  }

  get open() {
    const shown = shownRail(this.rail.state, this.key);
    return shown.open && shown.tab === SANDBOX_TAB;
  }
}

const chatOn = (state: RailState = closed()) => new Chat({ state });

describe('an agent that gives the sandbox back', () => {
  it('opens the tab on its sandbox and closes it on release', () => {
    const chat = chatOn().reply('run-1');
    chat.start('mcp__desk__remote_browser_click');
    expect(chat.open).toBe(true);
    expect(chat.shown).toBe(DESK.id);
    expect(selectedSandboxId(chat.rail.state, A)).toBe(DESK.id);

    const release = chat.start('mcp__desk__remote_browser_release');
    expect(chat.open).toBe(true);
    chat.finish(release, 'mcp__desk__remote_browser_release');
    expect(chat.open).toBe(false);
    expect(usesSandbox(chat.rail.state, A)).toBe(false);
  });

  it.each([
    ['tool.failed', { event: 'tool.failed' }],
    ['is_error', { is_error: true }],
    ['a result that is an error, not marked as one', { preview: '{"error":"No sandbox is held"}' }],
  ])('keeps the tab when the release failed: %s', (_how, end) => {
    const chat = chatOn().reply('run-1').use().release(end);
    expect(chat.open).toBe(true);
    // A second try that works closes it.
    expect(chat.release().open).toBe(false);
  });

  it('opens the tab again when the same reply uses the sandbox after the release', () => {
    const chat = chatOn().reply('run-1').use().release();
    expect(chat.open).toBe(false);
    chat.start('remote_browser_open');
    expect(chat.open).toBe(true);
    expect(chat.shown).toBe(DESK.id);
    expect(chat.end().open).toBe(true);
  });

  it('never counts a release as a use, also inside the wrapper tool', () => {
    expect(chatOn().reply('run-1').release().open).toBe(false);
    const chat = chatOn().reply('run-1');
    chat.call('tool_call', {}, 'Desk \u00b7 remote browser click');
    expect(chat.open).toBe(true);
    chat.call('tool_call', {}, 'Desk \u00b7 remote browser release +1');
    expect(chat.open).toBe(false);
  });

  it('ignores the release of another sandbox', () => {
    expect(chatOn().reply('run-1').use().call('other_release').open).toBe(true);
  });

  it('finds every step when one update brings several', () => {
    const call = (id: string, tool: string, status: RunToolCall['status']): RunToolCall => ({
      id, tool, status, preview: '', startedAt: 0,
    });
    const before = [call('1', 'remote_browser_click', 'running')];
    const after = [
      call('1', 'remote_browser_click', 'completed'),
      call('2', 'remote_browser_release', 'completed'),
      call('3', 'other_browser_open', 'running'),
    ];
    expect(sandboxCallsBetween(LIST, before, after)).toEqual([
      { kind: 'release', sandboxIds: [DESK.id] },
      { kind: 'use', sandboxId: OTHER.id },
    ]);
    expect(sandboxCallsBetween(LIST, after, after)).toEqual([]);
  });
});

describe('a tab the user closes during a reply', () => {
  it('stays closed for the rest of it, through a release, and may open in the next', () => {
    const chat = chatOn().reply('run-1').use();
    chat.rail.state = closeSandboxByHand(chat.rail.state, A, 'run-1', true);
    expect(chat.rail.state.tab).toBe(SANDBOX_TAB);
    expect(chat.use().open).toBe(false);
    expect(chat.release().use().open).toBe(false);
    expect(chat.end().reply('run-2').use().open).toBe(true);
  });

  it('stays closed when it was left open by an earlier reply', () => {
    const chat = chatOn().reply('run-1').use().end().reply('run-2');
    chat.rail.state = closeSandboxByHand(chat.rail.state, A, 'run-2', true);
    expect(chat.use().open).toBe(false);
  });

  it('counts closing only the tab, and leaves the rail as it is', () => {
    const chat = chatOn(initialRailState(true, 'files')).reply('run-1').use();
    chat.rail.state = setRail(chat.rail.state, A, true, 'files');
    chat.rail.state = closeSandboxByHand(chat.rail.state, A, 'run-1');
    expect(usesSandbox(chat.rail.state, A)).toBe(false);
    expect(shownRail(chat.rail.state, A)).toEqual({ open: true, tab: 'files' });
    expect(chat.release().use().open).toBe(false);
  });
});

describe('an agent that forgets to give the sandbox back', () => {
  it('keeps the tab at the end of the reply that used it, and loses it after one that did not', () => {
    const chat = chatOn().reply('run-1').use().end();
    expect(chat.open).toBe(true);
    chat.reply('run-2').call('terminal');
    expect(chat.open).toBe(true);
    expect(chat.end().open).toBe(false);
  });

  it('keeps the tab while later replies use the sandbox', () => {
    const chat = chatOn().reply('run-1').use().end().reply('run-2').use().end();
    expect(chat.open).toBe(true);
    expect(chat.reply('run-3').end('run.cancelled').open).toBe(false);
  });

  it('is only decided by a run that was seen as a whole', () => {
    const run = chatOn().reply('run-1').run!;
    expect(sawWholeRun(run)).toBe(true);
    expect(sawWholeRun({ ...run, joined: true })).toBe(false);
    expect(sawWholeRun(noteMissedPart(run))).toBe(false);
  });
});

describe('a tab of the user', () => {
  it('never closes by itself', () => {
    const chat = chatOn(setRail(closed(), A, true, SANDBOX_TAB)).reply('run-1').use().release().end();
    expect(chat.open).toBe(true);
    expect(chat.reply('run-2').end().open).toBe(true);
  });

  it.each([
    ['choosing the tab in view', (s: RailState) => setRail(s, A, true, SANDBOX_TAB)],
    ['coming back to the tab', (s: RailState) => setRail(setRail(s, A, true, 'files'), A, true, SANDBOX_TAB)],
    ['choosing a sandbox', (s: RailState) => selectSandbox(s, A, DESK.id)],
  ])('is one an agent opened, after %s', (_how, take) => {
    const chat = chatOn().reply('run-1').use();
    chat.rail.state = take(chat.rail.state);
    expect(chat.release().open).toBe(true);
    // The agent using it again does not take it back.
    chat.end().reply('run-2').use().release().end();
    expect(chat.reply('run-3').end().open).toBe(true);
  });
});

describe('ending a use', () => {
  it('works for a session that is not on screen, which opens nothing there', () => {
    const chat = chatOn().reply('run-1').use();
    chat.onScreen = false;
    chat.release();
    expect(chat.open).toBe(false);
    expect(chat.use().open).toBe(false);

    const forgetful = chatOn().reply('run-1').use().end();
    forgetful.onScreen = false;
    // Used off screen: that reply keeps it, the next one without does not.
    expect(forgetful.reply('run-2').use().end().open).toBe(true);
    expect(forgetful.reply('run-3').end().open).toBe(false);
  });

  it.each([
    ['closed', false],
    ['open on Files', true],
  ])('gives the session a window-wide rail that was %s, and leaves other sessions alone', (_how, open) => {
    let start = setRail(initialRailState(open, 'files'), B, true, SANDBOX_TAB, 'agent');
    start = followAgentCalls(start, B, 'run-b', true, [{ kind: 'use', sandboxId: DESK.id }]).state;
    const chat = chatOn(start).reply('run-1').use();
    const before = chat.rail.state;
    chat.release();
    const after = chat.rail.state;
    expect(shownRail(after, A).open).toBe(open);
    if (open) expect(shownRail(after, A).tab).toBe('files');
    expect([after.open, after.tab]).toEqual([before.open, before.tab]);
    expect(after.sandboxUses[B]).toBe(before.sandboxUses[B]);
  });

  it('leaves the rail toggle on the tab the user had last', () => {
    const chat = chatOn(initialRailState(false, 'files')).reply('run-1').use().release();
    expect(chat.rail.state.tab).toBe('files');
    expect(shownRail(setRail(chat.rail.state, A, true), A)).toEqual({ open: true, tab: 'files' });
  });

  it('unloads a sandbox behind another tab and leaves that tab', () => {
    const chat = chatOn().reply('run-1').use();
    chat.rail.state = setRail(chat.rail.state, A, true, 'files');
    chat.release();
    expect(usesSandbox(chat.rail.state, A)).toBe(false);
    expect(shownRail(chat.rail.state, A)).toEqual({ open: true, tab: 'files' });
  });

  it('follows a draft that gets its real key', () => {
    const draft = 'agent-alpha:draft-1';
    const chat = new Chat({ state: closed() }, draft).reply('run-1').use();
    chat.rail.state = moveSandboxUse(chat.rail.state, draft, A);
    chat.key = A;
    expect(chat.end().open).toBe(true);
    expect(chat.reply('run-2').end().open).toBe(false);

    // So does a tab closed by hand.
    const shut = new Chat({ state: closed() }, draft).reply('run-1').use();
    shut.rail.state = moveSandboxUse(closeSandboxByHand(shut.rail.state, draft, 'run-1', true), draft, A);
    shut.key = A;
    expect(shut.use().open).toBe(false);
  });
});

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UNTITLED_SESSION_TITLE, resolveSessionTitle, type LocalTitle } from './sessionTitle';
import {
  SUMMARY_TOOL_INTERVAL_BACKGROUND_MS,
  SUMMARY_TOOL_INTERVAL_MS,
  TITLE_EARLY_CHECK_MS,
  TITLE_FOLLOW_UP_MS,
  createSessionTitleSync,
} from './sessionTitleSync';
import type { SessionSummary } from './types';

const REF = { agentId: 'agent-alpha', sessionId: 'sess-1' };
const KEY = 'agent-alpha:sess-1';

function summary(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: UNTITLED_SESSION_TITLE,
    titleSource: 'none',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: 'api_server',
    ...over,
  };
}

const titled = (title: string, messageCount = 2) =>
  summary({ title, titleSource: 'gateway', messageCount });

/** A stand-in for what App.svelte holds, with a gateway whose answers the test sets. */
function harness(initial: SessionSummary = summary({ messageCount: 1 })) {
  const state = {
    sessions: new Map<string, SessionSummary>([[KEY, initial]]),
    local: new Map<string, LocalTitle>(),
    running: true,
    /** What the gateway stores right now. */
    gateway: summary(),
    renameFails: false,
  };
  const getSession = vi.fn(async () => ({ ...state.gateway }));
  const renameSession = vi.fn(async (_agentId: string, _sessionId: string, title: string) => {
    if (state.renameFails) throw new Error('HTTP 400: Title is already in use');
    state.gateway = { ...state.gateway, title, titleSource: 'gateway' };
    return { ...state.gateway };
  });
  const sync = createSessionTitleSync({
    getSession,
    renameSession,
    getSummary: (key) => state.sessions.get(key),
    putSummary: (s) => state.sessions.set(`${s.agentId}:${s.id}`, s),
    getLocalTitle: (key) => state.local.get(key),
    setLocalTitle: (key, value) => {
      if (value) state.local.set(key, value);
      else state.local.delete(key);
    },
    isRunning: () => state.running,
  });
  const shown = () => resolveSessionTitle(state.sessions.get(KEY)!, state.local.get(KEY));
  return { state, sync, getSession, renameSession, shown };
}

const provisional: LocalTitle = {
  title: 'Why does the export fail',
  source: 'provisional',
  basis: 'Why does the export fail',
};

describe('summary refresh around the first turn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('reads the summary at the first sign of life and once shortly after, and no more', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    expect(h.shown()).toBe('Why does the export fail');

    // The gateway has stored the message and a placeholder that repeats it.
    h.state.gateway = titled('Why does the export fail', 1);
    h.sync.onTurnAlive(REF);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getSession).toHaveBeenCalledTimes(1);
    expect(h.state.sessions.get(KEY)!.messageCount).toBe(1);

    // The generated title lands a moment later and is picked up by the one early check.
    h.state.gateway = titled('Nightly export failure', 1);
    await vi.advanceTimersByTimeAsync(TITLE_EARLY_CHECK_MS);
    expect(h.getSession).toHaveBeenCalledTimes(2);
    expect(h.shown()).toBe('Nightly export failure');
    expect(h.state.local.has(KEY)).toBe(false);

    // Nothing keeps asking while the turn goes on.
    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(h.getSession).toHaveBeenCalledTimes(2);
  });

  it('skips the early check when the gateway already named the session', async () => {
    const h = harness(titled('Nightly export failure'));
    h.sync.onTurnAlive(REF);
    await vi.advanceTimersByTimeAsync(TITLE_EARLY_CHECK_MS * 2);
    expect(h.getSession).not.toHaveBeenCalled();
  });

  it('reads the summary when the first turn ends and once shortly after', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.state.gateway = summary({ messageCount: 2 });

    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    expect(h.getSession).toHaveBeenCalledTimes(1);
    expect(h.state.sessions.get(KEY)!.messageCount).toBe(2);
    // Still provisional: the gateway gets its chance first.
    expect(h.renameSession).not.toHaveBeenCalled();
    expect(h.shown()).toBe('Why does the export fail');

    h.state.gateway = titled('Nightly export failure');
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.getSession).toHaveBeenCalledTimes(2);
    expect(h.shown()).toBe('Nightly export failure');
    expect(h.renameSession).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(10 * 60 * 1000);
    expect(h.getSession).toHaveBeenCalledTimes(2);
  });

  it('saves the provisional title through the rename path when the gateway never names the session', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.state.gateway = summary({ messageCount: 2 });

    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);

    expect(h.renameSession).toHaveBeenCalledTimes(1);
    expect(h.renameSession).toHaveBeenCalledWith('agent-alpha', 'sess-1', 'Why does the export fail');
    expect(h.state.sessions.get(KEY)).toMatchObject({
      title: 'Why does the export fail',
      titleSource: 'gateway',
    });
    // The gateway holds it now, so Iris no longer needs a title of its own.
    expect(h.state.local.has(KEY)).toBe(false);
    expect(h.shown()).toBe('Why does the export fail');
  });

  it('keeps showing the provisional title when the gateway refuses to save it', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.state.gateway = summary({ messageCount: 2 });
    h.state.renameFails = true;

    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);

    expect(h.renameSession).toHaveBeenCalledTimes(1);
    expect(h.shown()).toBe('Why does the export fail');
  });

  it('does not save a title when the follow-up read fails or the session holds no message', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.state.running = false;

    h.getSession.mockRejectedValue(new Error('offline'));
    await h.sync.onTurnEnded(REF);
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.renameSession).not.toHaveBeenCalled();

    // A turn that failed before the gateway stored anything leaves an empty session.
    h.getSession.mockImplementation(async () => summary({ messageCount: 0 }));
    await h.sync.onTurnEnded(REF);
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.renameSession).not.toHaveBeenCalled();
    expect(h.shown()).toBe('Why does the export fail');
  });

  it('does not save the provisional title while another turn is already running', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.state.gateway = summary({ messageCount: 2 });
    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    h.state.running = true; // the user sent the next message at once
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.renameSession).not.toHaveBeenCalled();
  });

  it('keeps a title the user typed mid-turn over the generated one', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);

    // The user renames while the turn runs; the gateway confirms the rename.
    h.sync.noteRename(KEY);
    h.state.local.set(KEY, { title: 'Export bug', source: 'user' });
    h.state.gateway = titled('Export bug', 1);
    h.sync.applyFresh(h.state.gateway, Date.now());
    expect(h.shown()).toBe('Export bug');

    // A gateway that overwrites it with a generated title does not change what is shown.
    h.state.gateway = titled('Nightly export failure');
    h.sync.onToolFinished(REF, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.shown()).toBe('Export bug');

    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.shown()).toBe('Export bug');
    expect(h.renameSession).not.toHaveBeenCalled();
  });

  it('hands a confirmed rename over to the gateway once the turn is over', async () => {
    const h = harness();
    h.sync.noteRename(KEY);
    h.state.local.set(KEY, { title: 'Export bug', source: 'user' });
    h.state.gateway = titled('Export bug');

    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    // The follow-up is still outstanding, so the user's copy is still held.
    expect(h.state.local.get(KEY)?.source).toBe('user');
    await vi.advanceTimersByTimeAsync(TITLE_FOLLOW_UP_MS);
    expect(h.state.local.has(KEY)).toBe(false);
    expect(h.shown()).toBe('Export bug');
  });

  it('ignores the title of an answer that was requested before a rename', async () => {
    const h = harness(titled('Old name'));
    h.state.running = false;
    let release: (s: SessionSummary) => void = () => {};
    h.getSession.mockImplementationOnce(
      () => new Promise<SessionSummary>((resolve) => (release = resolve)),
    );
    const pending = h.sync.refresh(REF);
    await vi.advanceTimersByTimeAsync(10);

    // Renamed while that read was on its way; the gateway's answer to the rename arrives first.
    h.sync.noteRename(KEY);
    h.sync.applyFresh(titled('New name'), Date.now());
    release(titled('Old name', 3));
    await pending;

    expect(h.state.sessions.get(KEY)).toMatchObject({ title: 'New name', messageCount: 3 });
  });

  it('limits reads triggered by tool activity, more so for a session out of view', async () => {
    const h = harness(titled('Nightly export failure'));
    h.state.gateway = titled('Nightly export failure', 3);

    h.sync.onToolFinished(REF, true);
    h.sync.onToolFinished(REF, true);
    await vi.advanceTimersByTimeAsync(SUMMARY_TOOL_INTERVAL_MS - 1);
    h.sync.onToolFinished(REF, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getSession).toHaveBeenCalledTimes(1);
    expect(h.state.sessions.get(KEY)!.messageCount).toBe(3);

    await vi.advanceTimersByTimeAsync(1);
    h.sync.onToolFinished(REF, true);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getSession).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(SUMMARY_TOOL_INTERVAL_MS);
    h.sync.onToolFinished(REF, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getSession).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(SUMMARY_TOOL_INTERVAL_BACKGROUND_MS);
    h.sync.onToolFinished(REF, false);
    await vi.advanceTimersByTimeAsync(0);
    expect(h.getSession).toHaveBeenCalledTimes(3);
  });

  it('does not bring back a session that was deleted while a read was on its way', async () => {
    const h = harness();
    const pending = h.sync.refresh(REF);
    h.state.sessions.delete(KEY);
    h.sync.forget(KEY);
    expect(await pending).toBeNull();
    expect(h.state.sessions.has(KEY)).toBe(false);
  });

  it('stops its timers when disposed', async () => {
    const h = harness();
    h.state.local.set(KEY, provisional);
    h.sync.onTurnAlive(REF);
    await vi.advanceTimersByTimeAsync(0);
    h.state.running = false;
    await h.sync.onTurnEnded(REF);
    const calls = h.getSession.mock.calls.length;
    h.sync.dispose();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(h.getSession).toHaveBeenCalledTimes(calls);
    expect(h.renameSession).not.toHaveBeenCalled();
  });
});

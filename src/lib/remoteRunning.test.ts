import { describe, expect, it } from 'vitest';
import {
  REMOTE_RUNNING_ACTIVE_POLL_MS,
  REMOTE_RUNNING_IDLE_POLL_MS,
  applyRemoteRunning,
  overlayRemoteRunning,
  remoteRunningPollDelay,
} from './remoteRunning';
import { resolveSessionIndicator } from './sessionStatus';
import type { SessionSummary } from './types';

function session(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Demo',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    status: 'idle',
    ...overrides,
  } as SessionSummary;
}

describe('a turn started outside Iris', () => {
  it('shows an idle session as working', () => {
    const shown = overlayRemoteRunning(session(), true, false);
    expect(shown.status).toBe('running');
    expect(resolveSessionIndicator(shown)).toEqual(resolveSessionIndicator(session({ status: 'running' })));
  });

  it('keeps the same object when nothing runs elsewhere', () => {
    const s = session();
    expect(overlayRemoteRunning(s, false, false)).toBe(s);
  });

  it('leaves a session alone that Iris streams itself', () => {
    const s = session({ status: 'needs_approval' });
    expect(overlayRemoteRunning(s, true, true)).toBe(s);
  });

  it('does not hide a failure or a pending approval', () => {
    const failed = session({ status: 'error' });
    const waiting = session({ status: 'needs_approval' });
    expect(overlayRemoteRunning(failed, true, false)).toBe(failed);
    expect(overlayRemoteRunning(waiting, true, false)).toBe(waiting);
  });
});

describe('comparing two answers', () => {
  const known = new Set(['agent-alpha:sess-1', 'agent-alpha:sess-2']);
  const none = new Set<string>();

  it('keeps the previous set when the content is unchanged', () => {
    const previous = new Set(['agent-alpha:sess-1']);
    const change = applyRemoteRunning(previous, ['agent-alpha:sess-1'], known, none);
    expect(change.running).toBe(previous);
    expect(change.refresh).toBe(false);
  });

  it('starts showing a turn without reading the list again', () => {
    const change = applyRemoteRunning(none, ['agent-alpha:sess-2'], known, none);
    expect([...change.running]).toEqual(['agent-alpha:sess-2']);
    expect(change.refresh).toBe(false);
  });

  it('reads the list again when a turn has ended', () => {
    const previous = new Set(['agent-alpha:sess-1', 'agent-alpha:sess-2']);
    const change = applyRemoteRunning(previous, ['agent-alpha:sess-2'], known, none);
    expect([...change.running]).toEqual(['agent-alpha:sess-2']);
    expect(change.refresh).toBe(true);
  });

  it('reads the list again once for a session it does not hold', () => {
    const first = applyRemoteRunning(none, ['agent-alpha:sess-new'], known, none);
    expect(first.refresh).toBe(true);
    const again = applyRemoteRunning(first.running, ['agent-alpha:sess-new'], known, new Set(['agent-alpha:sess-new']));
    expect(again.refresh).toBe(false);
  });

  it('notices a swap of one session for another', () => {
    const previous = new Set(['agent-alpha:sess-1']);
    const change = applyRemoteRunning(previous, ['agent-alpha:sess-2'], known, none);
    expect([...change.running]).toEqual(['agent-alpha:sess-2']);
    expect(change.refresh).toBe(true);
  });
});

describe('how often to ask', () => {
  it('asks more often while something runs elsewhere', () => {
    expect(remoteRunningPollDelay(new Set(['agent-alpha:sess-1']))).toBe(REMOTE_RUNNING_ACTIVE_POLL_MS);
    expect(remoteRunningPollDelay(new Set())).toBe(REMOTE_RUNNING_IDLE_POLL_MS);
    expect(REMOTE_RUNNING_ACTIVE_POLL_MS).toBeLessThan(REMOTE_RUNNING_IDLE_POLL_MS);
  });
});

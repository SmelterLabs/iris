import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_RESUME_AFTER_RESTART,
  describeRestartResumeNotice,
  parseAutoResumeAfterRestart,
  resolveRestartReopenSession,
  sessionsToReattachFromResume,
} from './restartResume';
import type {
  RestartResumeState,
  RestartResumeUpdatedEvent,
  RestartSessionEntry,
  SessionSummary,
} from './types';

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-alpha-1',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    title: 'Demo session',
    titleSource: 'user',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    projectName: 'Demo App',
    model: 'claude-fable-5-2',
    provider: 'anthropic',
    reasoningEffort: null,
    status: 'idle',
    pinned: false,
    archived: false,
    messageCount: 4,
    createdAt: 1700000000,
    updatedAt: 1700000100,
    source: 'api_server',
    preview: '',
    ...overrides,
  };
}

function makeEntry(overrides: Partial<RestartSessionEntry> = {}): RestartSessionEntry {
  return {
    agentId: 'agent-alpha',
    hostId: 'host-local',
    sessionId: 'sess-alpha-1',
    runId: 'run-1',
    status: 'running',
    state: 'pending',
    skipReason: null,
    ...overrides,
  };
}

function makeState(overrides: Partial<RestartResumeState> = {}): RestartResumeState {
  return {
    restartId: 'restart-001',
    capturedAtSecs: 1700000000,
    ttlSecs: 1800,
    gatewayRestarted: true,
    restartedHostId: 'host-local',
    activeSession: { agentId: 'agent-alpha', sessionId: 'sess-alpha-1' },
    sessions: [],
    counts: {
      pending: 0,
      resuming: 0,
      resumed: 0,
      reattached: 0,
      skipped: 0,
      failed: 0,
    },
    settled: true,
    ...overrides,
  };
}

function makeEvent(overrides: Partial<RestartResumeUpdatedEvent> = {}): RestartResumeUpdatedEvent {
  return {
    restartId: 'restart-001',
    gatewayRestarted: true,
    restartedHostId: 'host-local',
    activeSession: null,
    pending: 0,
    resuming: 0,
    resumed: 0,
    reattached: 0,
    skipped: 0,
    failed: 0,
    sessionIds: [],
    resumedSessionIds: [],
    reattachedSessionIds: [],
    skippedSessionIds: [],
    failedSessionIds: [],
    settled: true,
    sessions: [],
    ...overrides,
  };
}

describe('parseAutoResumeAfterRestart', () => {
  it('defaults to true when missing or unrecognized', () => {
    expect(DEFAULT_AUTO_RESUME_AFTER_RESTART).toBe(true);
    expect(parseAutoResumeAfterRestart(undefined)).toBe(true);
    expect(parseAutoResumeAfterRestart(null)).toBe(true);
    expect(parseAutoResumeAfterRestart('')).toBe(true);
    expect(parseAutoResumeAfterRestart('maybe')).toBe(true);
  });

  it('parses explicit boolean, string, and numeric values', () => {
    expect(parseAutoResumeAfterRestart(true)).toBe(true);
    expect(parseAutoResumeAfterRestart(false)).toBe(false);
    expect(parseAutoResumeAfterRestart('false')).toBe(false);
    expect(parseAutoResumeAfterRestart('OFF')).toBe(false);
    expect(parseAutoResumeAfterRestart('0')).toBe(false);
    expect(parseAutoResumeAfterRestart(0)).toBe(false);
    expect(parseAutoResumeAfterRestart('true')).toBe(true);
    expect(parseAutoResumeAfterRestart('yes')).toBe(true);
    expect(parseAutoResumeAfterRestart(1)).toBe(true);
  });
});

describe('resolveRestartReopenSession', () => {
  const s1 = makeSession({ agentId: 'agent-alpha', id: 'sess-alpha-1' });
  const s2 = makeSession({ agentId: 'agent-beta', id: 'sess-beta-2' });

  it('reopens the saved active session after an Iris restart', () => {
    const state = makeState({
      gatewayRestarted: false,
      activeSession: { agentId: 'agent-beta', sessionId: 'sess-beta-2' },
    });
    const found = resolveRestartReopenSession(state, [s1, s2], {
      hasDeepLink: false,
      currentSelectedKey: null,
    });
    expect(found).toEqual(s2);
  });

  it('never overrides an explicit iris:// deep link', () => {
    const state = makeState({
      activeSession: { agentId: 'agent-alpha', sessionId: 'sess-alpha-1' },
    });
    const found = resolveRestartReopenSession(state, [s1, s2], {
      hasDeepLink: true,
      currentSelectedKey: null,
    });
    expect(found).toBeNull();
  });

  it('does not displace a session already selected by the user or repeat for the same restartId', () => {
    const state = makeState({
      restartId: 'restart-abc',
      activeSession: { agentId: 'agent-alpha', sessionId: 'sess-alpha-1' },
    });
    expect(
      resolveRestartReopenSession(state, [s1, s2], {
        hasDeepLink: false,
        currentSelectedKey: 'agent-beta:sess-beta-2',
      }),
    ).toBeNull();
    expect(
      resolveRestartReopenSession(state, [s1, s2], {
        hasDeepLink: false,
        currentSelectedKey: null,
        appliedRestartId: 'restart-abc',
      }),
    ).toBeNull();
  });

  it('returns null when the saved session is not present in the session list', () => {
    const state = makeState({
      activeSession: { agentId: 'agent-alpha', sessionId: 'sess-missing' },
    });
    expect(
      resolveRestartReopenSession(state, [s1], {
        hasDeepLink: false,
        currentSelectedKey: null,
      }),
    ).toBeNull();
  });
});

describe('sessionsToReattachFromResume', () => {
  it('collects unique active, resumed, reattached, and user-waiting sessions while skipping completed ones', () => {
    const state = makeState({
      sessions: [
        makeEntry({ agentId: 'agent-alpha', sessionId: 's-resumed', state: 'resumed' }),
        makeEntry({ agentId: 'agent-alpha', sessionId: 's-reattached', state: 'reattached' }),
        makeEntry({
          agentId: 'agent-beta',
          sessionId: 's-approval',
          status: 'needs_approval',
          state: 'skipped',
          skipReason: 'waiting for user input/approval',
        }),
        makeEntry({
          agentId: 'agent-beta',
          sessionId: 's-done',
          status: 'running',
          state: 'skipped',
          skipReason: 'already completed',
        }),
        makeEntry({ agentId: 'agent-alpha', sessionId: 's-resumed', state: 'resumed' }),
      ],
    });
    expect(sessionsToReattachFromResume(state)).toEqual([
      { agentId: 'agent-alpha', sessionId: 's-resumed' },
      { agentId: 'agent-alpha', sessionId: 's-reattached' },
      { agentId: 'agent-beta', sessionId: 's-approval' },
    ]);
  });
});

describe('describeRestartResumeNotice', () => {
  it('formats resumed sessions copy from iris://restart-resume-updated', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 2,
        sessionIds: ['s1', 's2'],
        resumedSessionIds: ['s1', 's2'],
        sessions: [
          makeEntry({ sessionId: 's1', state: 'resumed' }),
          makeEntry({ sessionId: 's2', state: 'resumed' }),
        ],
      }),
    );
    expect(notice).toEqual({
      restartId: 'restart-001',
      tone: 'info',
      headline: 'Resumed 2 sessions after restart',
      detail: null,
      waitingSessions: [],
    });
  });

  it('formats re-attached sessions copy after an Iris-only restart', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        gatewayRestarted: false,
        reattached: 1,
        sessionIds: ['s1'],
        reattachedSessionIds: ['s1'],
        sessions: [makeEntry({ sessionId: 's1', state: 'reattached' })],
      }),
    );
    expect(notice).toEqual({
      restartId: 'restart-001',
      tone: 'info',
      headline: 'Re-attached 1 active session after restart',
      detail: null,
      waitingSessions: [],
    });
  });

  it('clearly notes sessions paused for approval or user answer alongside resumed sessions', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 2,
        skipped: 1,
        sessionIds: ['s1', 's2', 's3'],
        resumedSessionIds: ['s1', 's2'],
        skippedSessionIds: ['s3'],
        sessions: [
          makeEntry({ sessionId: 's1', state: 'resumed' }),
          makeEntry({ sessionId: 's2', state: 'resumed' }),
          makeEntry({
            agentId: 'agent-beta',
            sessionId: 's3',
            status: 'needs_approval',
            state: 'skipped',
            skipReason: 'waiting for user input/approval',
          }),
        ],
      }),
    );
    expect(notice).toEqual({
      restartId: 'restart-001',
      tone: 'warn',
      headline: 'Resumed 2 sessions after restart',
      detail: '1 session was paused because it is waiting for approval or your answer.',
      waitingSessions: [{ agentId: 'agent-beta', sessionId: 's3' }],
    });
  });

  it('surfaces a warning notice when only approval-paused sessions exist', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 2,
        skippedSessionIds: ['s1', 's2'],
        sessions: [
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's1',
            status: 'needs_approval',
            state: 'skipped',
            skipReason: 'waiting for user input/approval',
          }),
          makeEntry({
            agentId: 'agent-beta',
            sessionId: 's2',
            status: 'needs_input',
            state: 'skipped',
            skipReason: 'waiting for user input/approval',
          }),
        ],
      }),
    );
    expect(notice?.tone).toBe('warn');
    expect(notice?.headline).toBe('2 sessions paused after restart — waiting for approval or your answer');
    expect(notice?.waitingSessions).toEqual([
      { agentId: 'agent-alpha', sessionId: 's1' },
      { agentId: 'agent-beta', sessionId: 's2' },
    ]);
  });

  it('returns null when nothing was resumed, re-attached, paused for user, or failed', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        skippedSessionIds: ['s1'],
        sessions: [
          makeEntry({
            sessionId: 's1',
            state: 'skipped',
            skipReason: 'already completed',
          }),
        ],
      }),
    );
    expect(notice).toBeNull();
  });
});

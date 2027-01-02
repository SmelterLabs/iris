import { describe, expect, it } from 'vitest';
import {
  DEFAULT_AUTO_RESUME_AFTER_RESTART,
  countStoppedBackgroundTasks,
  describeRestartResumeNotice,
  formatStoppedTasksSummary,
  parseAutoResumeAfterRestart,
  resolveRestartReopenSession,
  resolveRestartSessionLabel,
  sessionsToReattachFromResume,
  shortRestartSessionId,
} from './restartResume';
import type {
  AgentConfig,
  RestartResumeState,
  RestartResumeUpdatedEvent,
  RestartSessionEntry,
  SessionSummary,
  StoppedBackgroundTask,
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
      stoppedTaskSessions: [],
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
      stoppedTaskSessions: [],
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
      stoppedTaskSessions: [],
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

function stoppedTask(command: string): StoppedBackgroundTask {
  return { taskId: `proc-${command.length}`, command, cwd: '/workspace/demo-app' };
}

describe('background tasks stopped by a gateway restart', () => {
  it('counts tasks handed to their agent apart from those that were not', () => {
    const counts = countStoppedBackgroundTasks(
      makeEvent({
        sessions: [
          makeEntry({ sessionId: 's1', state: 'resumed', backgroundTasks: [stoppedTask('npm run dev')] }),
          makeEntry({
            sessionId: 's2',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [stoppedTask('npm run watch')],
            backgroundTasksOmitted: 2,
          }),
          makeEntry({ sessionId: 's3', state: 'pending', backgroundTasks: [stoppedTask('sleep 9')] }),
        ],
      }),
    );
    expect(counts).toEqual({ handedToAgent: 1, notHandedToAgent: 3 });
    expect(countStoppedBackgroundTasks(null)).toEqual({ handedToAgent: 0, notHandedToAgent: 0 });
  });

  it('adds the handed-back tasks to a resumed-session notice', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 1,
        sessions: [
          makeEntry({
            state: 'resumed',
            backgroundTasks: [stoppedTask('npm run dev'), stoppedTask('python -m http.server')],
          }),
        ],
      }),
    );
    expect(notice?.tone).toBe('info');
    expect(notice?.headline).toBe('Resumed 1 session after restart');
    expect(notice?.detail).toBe(
      'The agents were asked to start again any of the 2 background tasks the restart stopped that are still needed.',
    );
  });

  it('names chats that were sent only their stopped tasks', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 1,
        sessions: [
          makeEntry({ status: 'idle', state: 'resumed', runId: null, backgroundTasks: [stoppedTask('npm run dev')] }),
        ],
      }),
    );
    expect(notice?.tone).toBe('info');
    expect(notice?.headline).toBe('Asked the agent in 1 chat to start stopped background tasks again');
    expect(notice?.detail).toBeNull();
  });

  it('mentions handed-back tasks when the headline is about another session', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 1,
        reattached: 1,
        sessions: [
          makeEntry({ sessionId: 's1', state: 'reattached' }),
          makeEntry({ sessionId: 's2', status: 'idle', state: 'resumed', runId: null, backgroundTasks: [stoppedTask('npm run dev')] }),
        ],
      }),
    );
    expect(notice?.headline).toBe('Re-attached 1 active session after restart');
    expect(notice?.detail).toBe(
      'Its agent was asked to start the background task the restart stopped again if it is still needed.',
    );
  });

  it('warns when auto-resume is off and nothing was sent', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        sessions: [
          makeEntry({
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [stoppedTask('npm run dev'), stoppedTask('npm run watch')],
          }),
        ],
      }),
    );
    expect(notice?.tone).toBe('warn');
    expect(notice?.headline).toBe('The gateway restart stopped 2 background tasks');
    expect(notice?.detail).toBe(
      'They were not handed back to their agents because auto-resume is off; ask in the chat if they are still needed.',
    );
  });

  it('adds tasks kept from a session waiting for approval to the paused notice', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        sessions: [
          makeEntry({
            status: 'needs_approval',
            state: 'skipped',
            skipReason: 'waiting for user input/approval',
            backgroundTasks: [stoppedTask('npm run dev')],
          }),
        ],
      }),
    );
    expect(notice?.headline).toBe('1 session paused after restart — waiting for approval or your answer');
    expect(notice?.detail).toBe(
      '1 background task stopped by the restart was not handed back to its agent; ask in the chat if it is still needed.',
    );
  });

  it('does not follow an idle session that was not sent a turn', () => {
    const targets = sessionsToReattachFromResume(
      makeEvent({
        sessions: [
          makeEntry({ sessionId: 'idle-skipped', status: 'idle', state: 'skipped' }),
          makeEntry({ sessionId: 'idle-pending', status: 'idle', state: 'pending' }),
          makeEntry({ sessionId: 'idle-resumed', status: 'idle', state: 'resumed' }),
        ],
      }),
    );
    expect(targets).toEqual([{ agentId: 'agent-alpha', sessionId: 'idle-resumed' }]);
  });

  it('populates stoppedTaskSessions for skipped and reattached entries while omitting resumed and pending entries', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        resumed: 1,
        reattached: 1,
        skipped: 2,
        sessions: [
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-handed',
            state: 'resumed',
            backgroundTasks: [stoppedTask('npm run dev')],
          }),
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-pending',
            state: 'pending',
            backgroundTasks: [stoppedTask('sleep 5')],
          }),
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-skipped',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [
              {
                taskId: 'proc-1',
                command: 'pnpm run dev --port 5173',
                label: 'Frontend dev server',
                cwd: '/workspace/demo-app',
              },
              stoppedTask('npm run watch'),
            ],
          }),
          makeEntry({
            agentId: 'agent-beta',
            sessionId: 's-reattached',
            state: 'reattached',
            backgroundTasks: [stoppedTask('pytest --watch')],
            backgroundTasksOmitted: 2,
          }),
          // Duplicate entry for the same agentId:sessionId must be deduplicated.
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-skipped',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [stoppedTask('duplicate-ignored')],
          }),
        ],
      }),
    );

    expect(notice?.stoppedTaskSessions).toEqual([
      {
        agentId: 'agent-alpha',
        sessionId: 's-skipped',
        taskCount: 2,
        taskLabels: ['Frontend dev server', 'npm run watch'],
      },
      {
        agentId: 'agent-beta',
        sessionId: 's-reattached',
        taskCount: 3,
        taskLabels: ['pytest --watch'],
      },
    ]);
    expect(notice?.detail).toContain('ask in those chats if they are still needed.');
  });

  it('never leaks withheld command text into stoppedTaskSessions taskLabels', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        sessions: [
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-secret',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [
              {
                taskId: 'proc-secret-1',
                command: 'API_TOKEN=[REDACTED] curl https://api.example.test',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-2',
                command: 'SECRET=[REDACTED] ./deploy.sh',
                label: 'Staging deploy watcher',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-3',
                command: 'BEARER=[REDACTED] sync',
                label: 'BEARER=[REDACTED] sync',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-4',
                command: 'SECRET_TOKEN=***  uvicorn app:app\n--reload --port 8000',
                label: 'SECRET_TOKEN=*** uvicorn app:app',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-5',
                command: 'cd /workspace/demo-app\n./agent-sync --workspace demo --key ***',
                label: './agent-sync --workspace demo…',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-6',
                command: '# API worker\nSECRET_TOKEN=***  uvicorn app:app',
                label: 'API worker',
                commandWithheld: true,
              },
              {
                taskId: 'proc-secret-7',
                command: '# ./agent-sync --workspace demo --key ***\nnpm run watch',
                label: './agent-sync --workspace demo…',
                commandWithheld: true,
              },
            ],
          }),
        ],
      }),
    );

    expect(notice?.stoppedTaskSessions).toEqual([
      {
        agentId: 'agent-alpha',
        sessionId: 's-secret',
        taskCount: 7,
        taskLabels: ['Staging deploy watcher', 'API worker'],
      },
    ]);
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('API_TOKEN');
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('SECRET=');
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('SECRET_TOKEN');
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('BEARER=');
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('agent-sync');
    expect(JSON.stringify(notice?.stoppedTaskSessions)).not.toContain('uvicorn');
  });

  it('keeps an explicit label matching a later line of a non-withheld multi-line command', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        sessions: [
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-multiline',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [
              {
                taskId: 'proc-dev',
                command: 'cd /workspace/demo-app\nnpm run dev',
                label: 'npm run dev',
                commandWithheld: false,
              },
            ],
          }),
        ],
      }),
    );

    expect(notice?.stoppedTaskSessions).toEqual([
      {
        agentId: 'agent-alpha',
        sessionId: 's-multiline',
        taskCount: 1,
        taskLabels: ['npm run dev'],
      },
    ]);
  });

  it('tracks sessions that only report backgroundTasksOmitted', () => {
    const notice = describeRestartResumeNotice(
      makeEvent({
        skipped: 1,
        sessions: [
          makeEntry({
            agentId: 'agent-alpha',
            sessionId: 's-omitted',
            status: 'idle',
            state: 'skipped',
            skipReason: 'auto-resume disabled',
            backgroundTasks: [],
            backgroundTasksOmitted: 4,
          }),
        ],
      }),
    );

    expect(notice?.stoppedTaskSessions).toEqual([
      {
        agentId: 'agent-alpha',
        sessionId: 's-omitted',
        taskCount: 4,
        taskLabels: [],
      },
    ]);
  });
});

function makeAgent(overrides: Partial<AgentConfig> = {}): AgentConfig {
  return {
    id: 'agent-alpha',
    hostId: 'host-local',
    profile: null,
    name: 'Alpha',
    color: '#6366f1',
    defaultProject: null,
    ...overrides,
  };
}

describe('resolveRestartSessionLabel & formatStoppedTasksSummary', () => {
  const alpha = makeAgent({ id: 'agent-alpha', name: 'Alpha' });
  const beta = makeAgent({ id: 'agent-beta', name: 'Beta' });

  it('prefers the session title and appends agent name when multiple agents exist', () => {
    const s1 = makeSession({
      agentId: 'agent-alpha',
      agentName: 'Alpha',
      id: 'sess-1',
      title: 'Fix checkout worker',
    });

    const single = resolveRestartSessionLabel(
      { agentId: 'agent-alpha', sessionId: 'sess-1' },
      [s1],
      [alpha],
    );
    expect(single).toEqual({
      title: 'Fix checkout worker',
      agentName: 'Alpha',
      displayLabel: 'Fix checkout worker',
      hasSessionTitle: true,
    });

    const multi = resolveRestartSessionLabel(
      { agentId: 'agent-alpha', sessionId: 'sess-1' },
      [s1],
      [alpha, beta],
    );
    expect(multi).toEqual({
      title: 'Fix checkout worker',
      agentName: 'Alpha',
      displayLabel: 'Fix checkout worker (Alpha)',
      hasSessionTitle: true,
    });
  });

  it('falls back cleanly to agent name or short session id before sessions load or when missing', () => {
    const knownAgent = resolveRestartSessionLabel(
      { agentId: 'agent-beta', sessionId: 'sess-1234567890abcdef' },
      [],
      [alpha, beta],
    );
    expect(knownAgent).toEqual({
      title: 'Beta · sess-123…',
      agentName: 'Beta',
      displayLabel: 'Beta · sess-123…',
      hasSessionTitle: false,
    });

    const unknownAgent = resolveRestartSessionLabel(
      { agentId: 'agent-missing', sessionId: 'sess-short' },
      [],
      [alpha],
    );
    expect(unknownAgent).toEqual({
      title: 'Chat sess-short',
      agentName: null,
      displayLabel: 'Chat sess-short',
      hasSessionTitle: false,
    });

    expect(shortRestartSessionId('  ')).toBe('chat');
  });

  it('formats stopped task summaries including omitted or withheld counts', () => {
    expect(
      formatStoppedTasksSummary({ taskCount: 1, taskLabels: ['Frontend dev server'] }),
    ).toBe('Frontend dev server');
    expect(
      formatStoppedTasksSummary({ taskCount: 3, taskLabels: ['Frontend dev server'] }),
    ).toBe('Frontend dev server (+2 more)');
    expect(
      formatStoppedTasksSummary({ taskCount: 3, taskLabels: ['a', 'b', 'c'] }, 2),
    ).toBe('a, b (+1 more)');
    expect(formatStoppedTasksSummary({ taskCount: 2, taskLabels: [] })).toBe(
      '2 stopped background tasks',
    );
    expect(formatStoppedTasksSummary({ taskCount: 1, taskLabels: [] })).toBe(
      '1 stopped background task',
    );
  });
});

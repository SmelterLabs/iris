// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  describeRestartResumeNotice,
  type RestartResumeNotice,
} from '../restartResume';
import type { AgentConfig, RestartResumeUpdatedEvent, SessionSummary } from '../types';
import RestartResumeToast from './RestartResumeToast.svelte';

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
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

function renderToast(
  notice: RestartResumeNotice | null,
  options: {
    sessions?: SessionSummary[];
    agents?: AgentConfig[];
    onDismiss?: () => void;
    onOpenSession?: (target: { agentId: string; sessionId: string }) => void;
  } = {},
) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  const onDismiss = options.onDismiss ?? vi.fn();
  const onOpenSession = options.onOpenSession ?? vi.fn();
  const props = $state({
    notice,
    sessions: options.sessions ?? [],
    agents: options.agents ?? [],
    onDismiss,
    onOpenSession,
  });
  mounted.push(
    mount(RestartResumeToast, {
      target,
      props,
    }),
  );
  flushSync();
  return { target, props, onDismiss, onOpenSession };
}

describe('RestartResumeToast', () => {
  it('renders nothing when notice is null', () => {
    const { target } = renderToast(null);
    expect(target.querySelector('[data-testid="restart-resume-toast"]')).toBeNull();
  });

  it('renders resumed notice copy and dismisses cleanly', () => {
    const { target, onDismiss } = renderToast({
      restartId: 'r-1',
      tone: 'info',
      headline: 'Resumed 2 sessions after restart',
      detail: null,
      waitingSessions: [],
      stoppedTaskSessions: [],
    });
    const toast = target.querySelector('[role="status"]');
    expect(toast).not.toBeNull();
    expect(toast?.textContent).toContain('Resumed 2 sessions after restart');
    expect(target.querySelector('button[aria-label="Dismiss restart resume notice"]')).not.toBeNull();

    target.querySelector<HTMLButtonElement>('button[aria-label="Dismiss restart resume notice"]')!.click();
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('surfaces approval-paused detail and lets the user jump to the waiting chat', () => {
    const { target, onOpenSession } = renderToast({
      restartId: 'r-2',
      tone: 'warn',
      headline: 'Resumed 1 session after restart',
      detail: '1 session was paused because it is waiting for approval or your answer.',
      waitingSessions: [{ agentId: 'agent-beta', sessionId: 'sess-approval-1' }],
      stoppedTaskSessions: [],
    });

    expect(target.textContent).toContain('Resumed 1 session after restart');
    expect(target.textContent).toContain(
      '1 session was paused because it is waiting for approval or your answer.',
    );

    const openBtn = Array.from(target.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Open waiting chat',
    );
    expect(openBtn).toBeDefined();
    openBtn!.click();

    expect(onOpenSession).toHaveBeenCalledWith({
      agentId: 'agent-beta',
      sessionId: 'sess-approval-1',
    });
  });

  it('names a single stopped-task chat with its task hint and opens it without dismissing', () => {
    const { target, onOpenSession, onDismiss } = renderToast(
      {
        restartId: 'r-3',
        tone: 'warn',
        headline: 'The gateway restart stopped 1 background task',
        detail:
          'It was not handed back to its agent because auto-resume is off; ask in the chat if it is still needed.',
        waitingSessions: [],
        stoppedTaskSessions: [
          {
            agentId: 'agent-alpha',
            sessionId: 'sess-billing',
            taskCount: 1,
            taskLabels: ['Frontend dev server'],
          },
        ],
      },
      {
        agents: [makeAgent({ id: 'agent-alpha', name: 'Alpha' })],
        sessions: [
          makeSession({
            agentId: 'agent-alpha',
            agentName: 'Alpha',
            id: 'sess-billing',
            title: 'Refactor billing worker',
          }),
        ],
      },
    );

    const btn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:sess-billing"]',
    );
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('Open "Refactor billing worker"');
    expect(btn?.textContent).toContain('Frontend dev server');
    expect(btn?.title).toContain('Refactor billing worker');
    expect(btn?.title).toContain('Frontend dev server');

    btn!.click();
    expect(onOpenSession).toHaveBeenCalledWith({
      agentId: 'agent-alpha',
      sessionId: 'sess-billing',
    });
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('renders distinct clickable targets for multiple stopped-task chats and supports overflow expansion', () => {
    const agents = [
      makeAgent({ id: 'agent-alpha', name: 'Alpha' }),
      makeAgent({ id: 'agent-beta', name: 'Beta' }),
    ];
    const sessions = [
      makeSession({ agentId: 'agent-alpha', agentName: 'Alpha', id: 's1', title: 'Checkout UI' }),
      makeSession({ agentId: 'agent-beta', agentName: 'Beta', id: 's2', title: 'API migration' }),
      makeSession({ agentId: 'agent-alpha', agentName: 'Alpha', id: 's3', title: 'Search index' }),
      makeSession({ agentId: 'agent-beta', agentName: 'Beta', id: 's4', title: 'Auth refresh' }),
      makeSession({ agentId: 'agent-alpha', agentName: 'Alpha', id: 's5', title: 'Docs polish' }),
    ];

    const { target, onOpenSession, onDismiss } = renderToast(
      {
        restartId: 'r-4',
        tone: 'warn',
        headline: 'The gateway restart stopped 6 background tasks',
        detail:
          'They were not handed back to their agents because auto-resume is off; ask in those chats if they are still needed.',
        waitingSessions: [],
        stoppedTaskSessions: [
          { agentId: 'agent-alpha', sessionId: 's1', taskCount: 2, taskLabels: ['vite', 'tsc --watch'] },
          { agentId: 'agent-beta', sessionId: 's2', taskCount: 1, taskLabels: ['pytest --watch'] },
          { agentId: 'agent-alpha', sessionId: 's3', taskCount: 1, taskLabels: ['indexer'] },
          { agentId: 'agent-beta', sessionId: 's4', taskCount: 1, taskLabels: ['token-worker'] },
          { agentId: 'agent-alpha', sessionId: 's5', taskCount: 1, taskLabels: ['docs-dev'] },
        ],
      },
      { agents, sessions },
    );

    expect(target.querySelectorAll('button[data-stopped-task-chat]').length).toBe(4);
    const firstBtn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:s1"]',
    );
    const secondBtn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-beta:s2"]',
    );
    expect(firstBtn?.textContent).toContain('Checkout UI (Alpha)');
    expect(firstBtn?.textContent).toContain('(2)');
    expect(firstBtn?.title).toContain('vite, tsc --watch');
    expect(secondBtn?.textContent).toContain('API migration (Beta)');

    firstBtn!.click();
    secondBtn!.click();
    expect(onOpenSession).toHaveBeenNthCalledWith(1, { agentId: 'agent-alpha', sessionId: 's1' });
    expect(onOpenSession).toHaveBeenNthCalledWith(2, { agentId: 'agent-beta', sessionId: 's2' });
    expect(onDismiss).not.toHaveBeenCalled();

    const expandBtn = target.querySelector<HTMLButtonElement>('button[data-stopped-task-toggle]');
    expect(expandBtn?.textContent?.trim()).toBe('+1 more');
    expandBtn!.click();
    flushSync();

    expect(target.querySelectorAll('button[data-stopped-task-chat]').length).toBe(5);
    expect(
      target.querySelector('button[data-stopped-task-chat="agent-alpha:s5"]')?.textContent,
    ).toContain('Docs polish (Alpha)');
    expect(
      target.querySelector('button[data-stopped-task-toggle]')?.textContent?.trim(),
    ).toBe('Show fewer');
  });

  it('reactively updates chat titles when sessions load after the notice is already shown', () => {
    const { target, props } = renderToast(
      {
        restartId: 'r-5',
        tone: 'warn',
        headline: 'The gateway restart stopped 1 background task',
        detail:
          'It was not handed back to its agent because auto-resume is off; ask in the chat if it is still needed.',
        waitingSessions: [],
        stoppedTaskSessions: [
          {
            agentId: 'agent-alpha',
            sessionId: 'sess-1234567890abcdef',
            taskCount: 1,
            taskLabels: ['npm run dev'],
          },
        ],
      },
      {
        agents: [makeAgent({ id: 'agent-alpha', name: 'Alpha' })],
        sessions: [],
      },
    );

    const beforeBtn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:sess-1234567890abcdef"]',
    );
    expect(beforeBtn?.textContent).toContain('Open "Alpha · sess-123…"');

    props.sessions = [
      makeSession({
        agentId: 'agent-alpha',
        agentName: 'Alpha',
        id: 'sess-1234567890abcdef',
        title: 'Live stream reconnect fix',
      }),
    ];
    flushSync();

    const afterBtn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:sess-1234567890abcdef"]',
    );
    expect(afterBtn?.textContent).toContain('Open "Live stream reconnect fix"');
    expect(afterBtn?.title).toContain('Live stream reconnect fix');
  });

  it('never renders raw or withheld command text when commandWithheld is true', () => {
    const event: RestartResumeUpdatedEvent = {
      restartId: 'r-secret',
      gatewayRestarted: true,
      restartedHostId: 'host-local',
      activeSession: null,
      pending: 0,
      resuming: 0,
      resumed: 0,
      reattached: 0,
      skipped: 1,
      failed: 0,
      sessionIds: ['sess-sec'],
      resumedSessionIds: [],
      reattachedSessionIds: [],
      skippedSessionIds: ['sess-sec'],
      failedSessionIds: [],
      settled: true,
      sessions: [
        {
          agentId: 'agent-alpha',
          hostId: 'host-local',
          sessionId: 'sess-sec',
          runId: null,
          status: 'idle',
          state: 'skipped',
          skipReason: 'auto-resume disabled',
          backgroundTasks: [
            {
              taskId: 'proc-sec',
              command: 'SECRET_TOKEN=super-secret-value ./run-sync.sh',
              commandWithheld: true,
            },
            {
              taskId: 'proc-sec-multi',
              command: 'SECRET_TOKEN=***  uvicorn app:app\n--reload',
              label: 'SECRET_TOKEN=*** uvicorn…',
              commandWithheld: true,
            },
          ],
        },
      ],
    };

    const notice = describeRestartResumeNotice(event);
    const { target } = renderToast(notice, {
      agents: [makeAgent()],
      sessions: [makeSession({ id: 'sess-sec', title: 'Secret sync chat' })],
    });

    const btn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:sess-sec"]',
    );
    expect(btn).not.toBeNull();
    expect(btn?.textContent).toContain('Open "Secret sync chat"');
    expect(btn?.title).toContain('2 stopped background tasks');
    expect(target.innerHTML).not.toContain('SECRET_TOKEN');
    expect(target.innerHTML).not.toContain('super-secret-value');
    expect(target.innerHTML).not.toContain('run-sync.sh');
    expect(target.innerHTML).not.toContain('uvicorn');
  });

  it('avoids duplicate buttons when the same session is in both waitingSessions and stoppedTaskSessions', () => {
    const { target, onOpenSession } = renderToast(
      {
        restartId: 'r-overlap',
        tone: 'warn',
        headline: '1 session paused after restart — waiting for approval or your answer',
        detail:
          '1 background task stopped by the restart was not handed back to its agent; ask in the chat if it is still needed.',
        waitingSessions: [{ agentId: 'agent-alpha', sessionId: 'sess-both' }],
        stoppedTaskSessions: [
          {
            agentId: 'agent-alpha',
            sessionId: 'sess-both',
            taskCount: 1,
            taskLabels: ['npm run dev'],
          },
        ],
      },
      {
        agents: [makeAgent()],
        sessions: [makeSession({ id: 'sess-both', title: 'Deploy review' })],
      },
    );

    const buttons = Array.from(target.querySelectorAll('button')).filter(
      (b) => b.getAttribute('aria-label') !== 'Dismiss restart resume notice',
    );
    expect(buttons).toHaveLength(1);
    expect(buttons[0].textContent).toContain('Open "Deploy review"');
    expect(buttons[0].title).toContain('waiting for approval or answer');
    expect(buttons[0].title).toContain('npm run dev');

    buttons[0].click();
    expect(onOpenSession).toHaveBeenCalledWith({
      agentId: 'agent-alpha',
      sessionId: 'sess-both',
    });
  });

  it('keeps distinct waiting-session and stopped-task buttons when they refer to different chats', () => {
    const { target, onOpenSession } = renderToast(
      {
        restartId: 'r-mixed',
        tone: 'warn',
        headline: '1 session paused after restart — waiting for approval or your answer',
        detail:
          '1 background task stopped by the restart was not handed back to its agent; ask in the chat if it is still needed.',
        waitingSessions: [{ agentId: 'agent-beta', sessionId: 'sess-wait' }],
        stoppedTaskSessions: [
          {
            agentId: 'agent-alpha',
            sessionId: 'sess-stopped',
            taskCount: 1,
            taskLabels: ['vite'],
          },
        ],
      },
      {
        agents: [
          makeAgent({ id: 'agent-alpha', name: 'Alpha' }),
          makeAgent({ id: 'agent-beta', name: 'Beta' }),
        ],
        sessions: [
          makeSession({ agentId: 'agent-alpha', agentName: 'Alpha', id: 'sess-stopped', title: 'Frontend dev' }),
          makeSession({ agentId: 'agent-beta', agentName: 'Beta', id: 'sess-wait', title: 'Release check' }),
        ],
      },
    );

    const stoppedBtn = target.querySelector<HTMLButtonElement>(
      'button[data-stopped-task-chat="agent-alpha:sess-stopped"]',
    );
    const waitingBtn = Array.from(target.querySelectorAll('button')).find(
      (b) => b.textContent?.trim() === 'Open waiting chat',
    );
    expect(stoppedBtn).not.toBeNull();
    expect(waitingBtn).toBeDefined();

    stoppedBtn!.click();
    waitingBtn!.click();
    expect(onOpenSession).toHaveBeenNthCalledWith(1, {
      agentId: 'agent-alpha',
      sessionId: 'sess-stopped',
    });
    expect(onOpenSession).toHaveBeenNthCalledWith(2, {
      agentId: 'agent-beta',
      sessionId: 'sess-wait',
    });
  });
});

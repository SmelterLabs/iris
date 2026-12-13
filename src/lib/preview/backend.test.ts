import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AllJobsResponse, AllSessionsResponse, AppBootstrap, RunStreamPayload, SessionSummary } from '../types';
import {
  _resetPreviewBackendForTest,
  connectPreviewEvents,
  handlePreviewCommand,
  previewCommandNames,
} from './backend';

const call = <T>(cmd: string, args: Record<string, unknown> = {}) =>
  handlePreviewCommand(cmd, args) as Promise<T>;

const listSessions = async () => (await call<AllSessionsResponse>('list_all_sessions')).sessions;

describe('the Preview mode backend', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-03-09T12:00:00Z'));
    _resetPreviewBackendForTest();
  });

  afterEach(() => {
    _resetPreviewBackendForTest();
    vi.useRealTimers();
  });

  it('starts with hosts, agents, projects and sessions across them', async () => {
    const boot = await call<AppBootstrap>('get_app_bootstrap');
    expect(boot.config.hosts.length).toBeGreaterThanOrEqual(2);
    expect(boot.config.agents.length).toBeGreaterThanOrEqual(3);
    expect(boot.config.projects.length).toBeGreaterThanOrEqual(3);
    expect(boot.configPath).toMatch(/preview mode/i);

    const { sessions, errors } = await call<AllSessionsResponse>('list_all_sessions', {
      query: { limit: 200 },
    });
    expect(errors).toEqual([]);
    expect(sessions.length).toBeGreaterThanOrEqual(6);
    expect(new Set(sessions.map((s) => s.projectName)).size).toBeGreaterThanOrEqual(3);
    expect(new Set(sessions.map((s) => s.agentId)).size).toBe(3);
    expect(sessions.some((s) => s.pinned)).toBe(true);
    expect(sessions.some((s) => s.archived)).toBe(true);
    // Every session belongs to a configured agent on a configured host.
    for (const s of sessions) {
      expect(boot.config.agents.some((a) => a.id === s.agentId && a.hostId === s.hostId)).toBe(true);
    }
  });

  it('is the same on every load', async () => {
    const first = await listSessions();
    _resetPreviewBackendForTest();
    expect(await listSessions()).toEqual(first);
  });

  it('serves multi-turn transcripts with code blocks and tool calls', async () => {
    const res = await call<{ data: Array<{ role: string; content: string; tool_calls?: unknown }> }>(
      'get_session_messages',
      { agentId: 'agent-alpha', sessionId: 'session-dark-mode', limit: 200 },
    );
    expect(res.data.filter((m) => m.role === 'user').length).toBeGreaterThanOrEqual(2);
    expect(res.data.some((m) => m.role === 'assistant' && m.content.includes('```ts'))).toBe(true);
    expect(res.data.some((m) => m.role === 'tool')).toBe(true);
    expect(res.data.some((m) => Array.isArray(m.tool_calls))).toBe(true);
  });

  it('renames, pins, archives and deletes a session in memory', async () => {
    const ref = { agentId: 'agent-alpha', sessionId: 'session-flaky-checkout' };
    const renamed = await call<SessionSummary>('patch_session', {
      ...ref,
      patch: { title: 'Checkout test race', pinned: true },
    });
    expect(renamed.title).toBe('Checkout test race');
    expect(renamed.titleSource).toBe('user');
    expect(renamed.pinned).toBe(true);
    expect((await call<SessionSummary>('get_session', ref)).title).toBe('Checkout test race');

    const archived = await call<SessionSummary>('patch_session', { ...ref, patch: { archived: true } });
    expect(archived.status).toBe('archived');

    await call('delete_session', ref);
    expect((await listSessions()).some((s) => s.id === ref.sessionId)).toBe(false);
    await expect(call('get_session', ref)).rejects.toThrow(/no longer exists/);
  });

  it('creates a session in a project folder and streams a scripted reply to a message', async () => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });

    const created = await call<SessionSummary>('create_session', {
      agentId: 'agent-beta',
      request: { cwd: '/workspace/docs-site' },
    });
    expect(created.projectName).toBe('Docs Site');
    expect(created.messageCount).toBe(0);

    const sent = await call<{ runId: string; inputText: string }>('send_turn', {
      agentId: 'agent-beta',
      request: { body: { session_id: created.id }, text: 'Hello there', items: [], cwd: null, idempotencyKey: null },
    });
    expect(sent.inputText).toBe('Hello there');
    expect(await call<string[]>('list_running_sessions')).toEqual([`agent-beta:${created.id}`]);

    await vi.runAllTimersAsync();

    const kinds = events.map((e) => (e.frame?.json as { event: string }).event);
    expect(events.every((e) => e.runId === sent.runId && e.agentId === 'agent-beta')).toBe(true);
    expect(kinds[0]).toBe('run.started');
    expect(kinds).toContain('message.delta');
    expect(kinds[kinds.length - 1]).toBe('run.completed');
    const done = events[events.length - 1].frame?.json as { output: string };
    expect(done.output).toContain('Preview mode');
    expect(done.output).toContain('Hello there');

    expect(await call<string[]>('list_running_sessions')).toEqual([]);
    expect(await call('get_run', { agentId: 'agent-beta', runId: sent.runId })).toMatchObject({
      status: 'completed',
    });
    const stored = await call<{ data: Array<{ role: string; content: string }> }>('get_session_messages', {
      agentId: 'agent-beta',
      sessionId: created.id,
    });
    expect(stored.data[0]).toMatchObject({ role: 'user', content: 'Hello there' });
    expect(stored.data[stored.data.length - 1]).toMatchObject({ role: 'assistant', content: done.output });
    expect((await call<SessionSummary>('get_session', { agentId: 'agent-beta', sessionId: created.id })).messageCount).toBe(
      stored.data.length,
    );
  });

  it('stops a reply that is still streaming', async () => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((_name, payload) => events.push(payload as RunStreamPayload));
    const sent = await call<{ runId: string }>('send_turn', {
      agentId: 'agent-alpha',
      request: { body: { session_id: 'session-iso-dates' }, text: 'Stop me' },
    });
    await vi.advanceTimersByTimeAsync(300);
    await call('stop_run', { agentId: 'agent-alpha', runId: sent.runId });
    const count = events.length;
    await vi.runAllTimersAsync();

    expect(events).toHaveLength(count);
    expect((events[count - 1].frame?.json as { event: string }).event).toBe('run.cancelled');
    expect(await call('get_run', { agentId: 'agent-alpha', runId: sent.runId })).toMatchObject({
      status: 'cancelled',
    });
  });

  it.each([
    ['agent', 'settings_remove_agent', { agentId: 'agent-gamma' }],
    ['host', 'settings_remove_host', { hostId: 'host-studio', agents: 'remove', reassignTo: null }],
  ])('keeps answering when the %s of a streaming reply is removed', async (_what, command, args) => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });
    await call('send_turn', {
      agentId: 'agent-gamma',
      request: { body: { session_id: 'session-ingest-triage' }, text: 'Still there?' },
    });
    await vi.advanceTimersByTimeAsync(300);
    const count = events.length;

    await call(command, args);
    const health = await call<Array<{ activeRuns: number }>>('get_hosts_health');
    expect(health.every((h) => h.activeRuns === 0)).toBe(true);
    expect(await call<string[]>('list_running_sessions')).toEqual([]);
    expect((await listSessions()).some((s) => s.agentId === 'agent-gamma')).toBe(false);

    await vi.runAllTimersAsync();
    expect(events).toHaveLength(count);
  });

  it('lists sample jobs and applies job changes in memory', async () => {
    const { jobs } = await call<AllJobsResponse>('list_all_jobs');
    expect(jobs.length).toBeGreaterThanOrEqual(3);
    expect(jobs.some((j) => !j.enabled)).toBe(true);

    const first = jobs.find((j) => j.enabled)!;
    await call('pause_job', { agentId: first.agentId, jobId: first.id });
    await call('create_job', {
      agentId: 'agent-alpha',
      body: { name: 'Hourly check', schedule: '0 * * * *', prompt: 'Check.' },
    });
    const after = (await call<AllJobsResponse>('list_all_jobs')).jobs;
    expect(after.find((j) => j.id === first.id)).toMatchObject({ enabled: false, state: 'paused' });
    expect(after.find((j) => j.name === 'Hourly check')).toMatchObject({
      scheduleDisplay: '0 * * * *',
      agentName: 'Atlas',
    });
  });

  it('applies workspace settings changes and announces the new configuration', async () => {
    const changed: unknown[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://config-changed') changed.push(payload);
    });
    const snapshot = await call<{ agents: Array<{ id: string; name: string }> }>('settings_update_agent', {
      agentId: 'agent-alpha',
      input: { name: 'Atlas Prime', color: '#ffffff', hostId: 'host-local', profile: null, defaultProject: null },
    });
    expect(snapshot.agents.find((a) => a.id === 'agent-alpha')?.name).toBe('Atlas Prime');
    expect(changed).toHaveLength(1);
    expect((await listSessions()).find((s) => s.agentId === 'agent-alpha')?.agentName).toBe('Atlas Prime');
  });

  it('keeps interface preferences for the page without a config file', async () => {
    const boot = await call<AppBootstrap>('get_app_bootstrap');
    await call('save_ui_preferences', { ui: { ...boot.config.ui, density: 'compact' } });
    expect((await call<AppBootstrap>('get_app_bootstrap')).config.ui.density).toBe('compact');
  });

  it('answers the workspace rail from the sample folders', async () => {
    const dir = await call<{ status: string; entries: Array<{ name: string; kind: string }> }>(
      'list_workspace_dir',
      { agentId: 'agent-alpha', path: '/workspace/demo-app' },
    );
    expect(dir.status).toBe('ok');
    expect(dir.entries.map((e) => e.name)).toEqual(['src', 'tests', 'package.json', 'README.md']);

    const file = await call<{ status: string; content: string }>('preview_workspace_file', {
      agentId: 'agent-alpha',
      path: 'src/theme.ts',
      base: '/workspace/demo-app',
    });
    expect(file).toMatchObject({ status: 'ok' });
    expect(file.content).toContain('ThemeChoice');

    const changes = await call<{ status: string; files: unknown[] }>('get_session_changes', {
      agentId: 'agent-alpha',
      cwd: '/workspace/demo-app',
    });
    expect(changes.status).toBe('ok');
    expect(changes.files.length).toBeGreaterThan(0);

    expect(
      await call('list_workspace_dir', { agentId: 'agent-alpha', path: '/somewhere/else' }),
    ).toMatchObject({ status: 'missing' });
  });

  it('rejects a command it cannot stand in for, naming Preview mode', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(call('terminal_spawn')).rejects.toThrow(/Preview mode: 'terminal_spawn'/);
    info.mockRestore();
  });

  it('answers every command the app sends while it starts', () => {
    const startup = [
      'get_app_bootstrap',
      'sandboxes_list',
      'load_local_session_state',
      'get_session_seen',
      'get_session_links',
      'get_hosts_health',
      'list_all_sessions',
      'list_pending_approvals',
      'list_running_sessions',
      'take_pending_deep_link',
      'check_app_updates',
      'get_deploy_status',
      'get_account_pool',
    ];
    expect(previewCommandNames()).toEqual(expect.arrayContaining(startup));
  });
});

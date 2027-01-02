import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runOfLastResult } from '../chatJobs';
import type { GpuDevice } from '../gpuStatus';
import type { LocalModelList, LocalModelPlan } from '../localModels';
import { isOlderApiChat, sessionConnectionAgents } from '../sessions';
import type {
  AllJobsResponse,
  JobRecord,
  JobRuns,
  AllSessionsResponse,
  AppBootstrap,
  CustomEndpointReply,
  ModelOptionsResponse,
  BackgroundTaskControlResult,
  BackgroundTaskList,
  BackgroundTaskOutput,
  RunStreamPayload,
  SessionLinkStatus,
  SessionSummary,
} from '../types';
import {
  _resetPreviewBackendForTest,
  connectPreviewEvents,
  handlePreviewCommand,
  PREVIEW_APPROVAL_TIMEOUT_S,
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

  it('manages endpoints per profile and discovers loaded versus offline models', async () => {
    const agentId = 'agent-alpha';
    const endpointCall = (request: Record<string, unknown>, target = agentId) =>
      call<CustomEndpointReply>('custom_endpoints', { agentId: target, request });
    const initial = await endpointCall({ action: 'list' });
    expect(initial.endpoints).toHaveLength(2);
    const status = await endpointCall({ action: 'status', ids: initial.endpoints.map((row) => row.id) });
    expect(status.endpoints.map((row) => row.models)).toEqual([['demo/loaded'], []]);
    const saved = await endpointCall({
      action: 'save', id: null, name: 'Manual endpoint', api_url: 'http://127.0.0.1:8090/v1', model: 'demo/manual',
    });
    const id = saved.endpoints[2].id;
    expect((await call<ModelOptionsResponse>('get_model_options', { agentId })).providers.find((p) => p.slug === id)?.models).toEqual(['demo/manual']);
    expect((await endpointCall({ action: 'list' }, 'agent-gamma')).endpoints).toHaveLength(2);
    await endpointCall({ action: 'save', id, name: 'Manual endpoint', api_url: 'http://127.0.0.1:8090/v1', model: 'demo/edited' });
    expect((await call<ModelOptionsResponse>('refresh_model_options', { agentId })).providers.find((p) => p.slug === id)?.models).toEqual(['demo/edited']);
    await endpointCall({ action: 'delete', id });
    expect((await call<ModelOptionsResponse>('get_model_options', { agentId })).providers.some((p) => p.slug === id)).toBe(false);
  });

  it('plans, confirms, serializes and verifies a Preview model swap and unload', async () => {
    const agentId = 'agent-alpha';
    const runtime = <T>(request: Record<string, unknown>) => call<T>('local_model_runtime', { agentId, request });
    const initial = await runtime<LocalModelList>({ action: 'list' });
    const [loaded, offline] = initial.entries;
    expect(loaded.status).toBe('Ready');
    expect(offline.status).toBe('Stopped');
    const plan = await runtime<LocalModelPlan>({ action: 'plan', binding: offline.binding, unload: false });
    expect(plan).toMatchObject({ currentModel: loaded.binding.model, requestedModel: offline.binding.model, conflictPort: 9000 });
    expect(await runtime<LocalModelList>({ action: 'list' })).toEqual(initial);
    const apply = { action: 'apply', binding: offline.binding, unload: false, token: plan.token };
    await expect(runtime({ ...apply, allowConflict: false })).rejects.toThrow(/review the action/i);
    const progress: string[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://local-model-progress') progress.push((payload as { phase: string }).phase);
    });
    const swapping = runtime({ ...apply, allowConflict: true });
    await expect(runtime({ ...apply, allowConflict: true })).rejects.toThrow(/in progress/);
    await vi.runAllTimersAsync();
    await expect(swapping).resolves.toEqual({ ready: true });
    expect(progress).toEqual(['Unloading', 'Starting']);
    expect((await runtime<LocalModelList>({ action: 'list' })).entries.map((entry) => entry.status)).toEqual(['Stopped', 'Ready']);
    await expect(runtime({ ...apply, allowConflict: true })).rejects.toThrow(/state changed/i);
    const unload = await runtime<LocalModelPlan>({ action: 'plan', binding: offline.binding, unload: true });
    const unloading = runtime({ action: 'apply', binding: offline.binding, unload: true, token: unload.token, allowConflict: false });
    await vi.runAllTimersAsync();
    await expect(unloading).resolves.toEqual({ ready: false });
    expect((await runtime<LocalModelList>({ action: 'list' })).entries.map((entry) => entry.status)).toEqual(['Stopped', 'Stopped']);
    expect(await call('local_model_runtime', { agentId: 'agent-gamma', request: { action: 'list' } })).toEqual({ available: false, entries: [] });
  });

  it('unloads under a running turn only with consent, and frees the sample video memory', async () => {
    const agentId = 'agent-alpha';
    const runtime = <T>(request: Record<string, unknown>) => call<T>('local_model_runtime', { agentId, request });
    const [loaded] = (await runtime<LocalModelList>({ action: 'list' })).entries;
    const used = async () => (await call<GpuDevice[]>('get_host_gpus', { hostId: 'host-local' }))[0].memoryUsedBytes;
    const before = await used();
    expect(await runtime<LocalModelPlan>({ action: 'plan', binding: loaded.binding, unload: true })).toMatchObject({ unload: true, ready: true, activeTurns: 0 });
    const session = await call<SessionSummary>('create_session', { agentId: 'agent-beta', request: {} });
    await call('set_session_model', { agentId: 'agent-beta', sessionId: session.id, body: { model: 'demo/loaded' } });
    await call('send_turn', { agentId: 'agent-beta', request: { body: { session_id: session.id }, text: 'approval', items: [], cwd: null } });
    const plan = await runtime<LocalModelPlan>({ action: 'plan', binding: loaded.binding, unload: true });
    expect(plan.activeTurns).toBe(1);
    const apply = { action: 'apply', binding: loaded.binding, unload: true, token: plan.token, allowConflict: false };
    await expect(runtime(apply)).rejects.toThrow(/started a turn/i);
    const unloading = runtime({ ...apply, allowActiveTurns: true });
    await vi.advanceTimersByTimeAsync(1000);
    await expect(unloading).resolves.toEqual({ ready: false });
    expect((await runtime<LocalModelList>({ action: 'list' })).entries[0].status).toBe('Stopped');
    await vi.runAllTimersAsync();
    expect(await used()).toBeLessThan(before);
  });

  it('blocks a turn in another session, rejects stale bindings and simulates failed startup', async () => {
    const agentId = 'agent-alpha';
    const runtime = <T>(request: Record<string, unknown>) => call<T>('local_model_runtime', { agentId, request });
    const [, offline] = (await runtime<LocalModelList>({ action: 'list' })).entries;
    const planRequest = { action: 'plan', binding: offline.binding, unload: false };
    const session = await call<SessionSummary>('create_session', { agentId: 'agent-beta', request: {} });
    await call('send_turn', { agentId: 'agent-beta', request: { body: { session_id: session.id }, text: 'approval', items: [], cwd: null } });
    // A turn on a model served elsewhere leaves the local servers free to swap.
    await expect(runtime(planRequest)).resolves.toMatchObject({ ready: false });
    await call('set_session_model', { agentId: 'agent-beta', sessionId: session.id, body: { model: 'demo/loaded' } });
    await expect(runtime(planRequest)).rejects.toThrow(/turn is active/i);
    await vi.runAllTimersAsync();
    const old = await runtime<LocalModelPlan>(planRequest);
    await runtime({ action: 'save', binding: offline.binding, settings: { ...offline.settings, start: { executable: '/preview/model-server', args: ['fail'] } } });
    await expect(runtime({ ...planRequest, action: 'apply', token: old.token, allowConflict: true })).rejects.toThrow(/state changed/i);
    const plan = await runtime<LocalModelPlan>(planRequest);
    const failing = runtime({ ...planRequest, action: 'apply', token: plan.token, allowConflict: true });
    const rejected = expect(failing).rejects.toThrow(/exact model ID/i);
    await vi.runAllTimersAsync();
    await rejected;
    expect((await runtime<LocalModelList>({ action: 'list' })).entries.map((entry) => entry.status)).toEqual(['Stopped', 'Stopped']);
    await call('custom_endpoints', { agentId, request: { action: 'save', id: offline.binding.endpointId, name: 'Offline demo', api_url: offline.binding.apiUrl, model: 'demo/changed' } });
    await expect(runtime(planRequest)).rejects.toThrow(/no longer match/i);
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

  it('hides and restores projects, and brings a folder back for a new session or project', async () => {
    const hidden = async () => (await call<AppBootstrap>('get_app_bootstrap')).config.ui.hiddenProjects ?? [];
    const notes = { name: 'notes', path: '/workspace/notes', hostId: 'host-local' };
    const start = () => call('create_session', { agentId: 'agent-alpha', request: { cwd: '/workspace/notes' } });

    await call('settings_hide_projects', { folders: [notes] });
    expect(await hidden()).toMatchObject([notes]);
    const events: string[] = [];
    connectPreviewEvents((name) => events.push(name));
    await start();
    expect(await hidden()).toEqual([]);
    expect(events).toEqual(['iris://ui-changed']);

    await call('settings_hide_projects', { folders: [notes] });
    await call('settings_create_project', { input: { name: 'Notes', path: '/workspace/notes' } });
    expect(await hidden()).toEqual([]);

    await call('settings_remove_project', { projectId: 'demo-app', reassignTo: null });
    expect(await hidden()).toMatchObject([{ name: 'Demo App', path: '/workspace/demo-app' }]);
    const restored = await call<{ projects: Array<{ name: string }> }>('settings_restore_project', {
      path: '/workspace/demo-app',
      hostId: null,
    });
    expect(restored.projects.map((p) => p.name)).toContain('Demo App');
    expect(await hidden()).toEqual([]);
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

  it('scripts an approval that times out without an event and refuses a late answer', async () => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });
    const created = await call<SessionSummary>('create_session', { agentId: 'agent-beta', request: {} });
    const sent = await call<{ runId: string }>('send_turn', {
      agentId: 'agent-beta',
      request: { body: { session_id: created.id }, text: 'Show an approval', items: [], cwd: null, idempotencyKey: null },
    });
    const json = () => events.map((e) => e.frame?.json as Record<string, unknown>);

    await vi.advanceTimersByTimeAsync(1000);
    const request = json().find((e) => e.event === 'approval.request');
    expect(request).toMatchObject({ timeout_s: PREVIEW_APPROVAL_TIMEOUT_S, command: 'rm -rf build/' });

    await vi.runAllTimersAsync();
    const kinds = json().map((e) => e.event);
    expect(kinds).not.toContain('approval.responded');
    expect(kinds).toContain('tool.failed');
    expect(kinds[kinds.length - 1]).toBe('run.completed');
    await expect(
      call('approve_run', { agentId: 'agent-beta', runId: sent.runId, body: { choice: 'once', request_id: request?.request_id } }),
    ).rejects.toThrow(/approval_not_pending/);
  });

  it('runs the approved command when the scripted approval is answered in time', async () => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });
    const created = await call<SessionSummary>('create_session', { agentId: 'agent-beta', request: {} });
    const sent = await call<{ runId: string }>('send_turn', {
      agentId: 'agent-beta',
      request: { body: { session_id: created.id }, text: 'approval please', items: [], cwd: null, idempotencyKey: null },
    });
    await vi.advanceTimersByTimeAsync(1000);
    await call('approve_run', { agentId: 'agent-beta', runId: sent.runId, body: { choice: 'once' } });
    await vi.runAllTimersAsync();
    const kinds = events.map((e) => (e.frame?.json as { event: string }).event);
    expect(kinds).toContain('approval.responded');
    expect(kinds).toContain('tool.completed');
    expect(kinds).not.toContain('tool.failed');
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

  it('lists one agent’s jobs, some of them linked to the chat that created them', async () => {
    const jobs = await call<JobRecord[]>('list_agent_jobs', { agentId: 'agent-beta' });
    expect(jobs.every((j) => j.agentId === 'agent-beta')).toBe(true);
    const linked = jobs.filter((j) => j.originChatId === 'session-csv-libraries');
    expect(linked.length).toBe(2);
    expect(linked.some((j) => j.running)).toBe(true);
  });

  it('dates the sample jobs as their schedules say', async () => {
    // They are dated when the module loads, so it is loaded again under this test's clock.
    vi.resetModules();
    const fresh = await import('./backend');
    const { jobs } = (await fresh.handlePreviewCommand('list_all_jobs', {})) as AllJobsResponse;
    const clock = (iso: string | null) => iso && new Date(iso).toTimeString().slice(0, 5);
    const audit = jobs.find((j) => j.id === 'job-dependency-audit')!;
    const ingest = jobs.find((j) => j.id === 'job-ingest-check')!;
    expect([audit.lastRunAt, audit.nextRunAt].map(clock)).toEqual(['09:00', '09:00']);
    expect([ingest.lastRunAt, ingest.nextRunAt].map(clock)).toEqual(['06:30', '06:30']);
    expect([0, 6]).not.toContain(new Date(audit.nextRunAt!).getDay());
  });

  it('dates a job that is created, changed or resumed as its schedule says', async () => {
    const at = (day: number, hour: number, minute: number) => new Date(2026, 2, day, hour, minute, 20).toISOString();
    const agentId = 'agent-alpha';
    const job = await call<JobRecord>('create_job', { agentId, body: { name: 'A', schedule: '0 7 * * 3', prompt: 'B' } });
    expect(job.nextRunAt).toBe(at(11, 7, 0));
    const patch = (schedule: string) => call<JobRecord>('patch_job', { agentId, jobId: job.id, body: { schedule } });
    expect((await patch('every 2h')).nextRunAt).toBe(new Date(Date.now() + 7_200_000).toISOString());
    expect((await patch('0 9 1 * *')).nextRunAt).toBeNull();
    await patch('0 7 * * 4');
    await call('pause_job', { agentId, jobId: job.id });
    expect((await call<JobRecord>('resume_job', { agentId, jobId: job.id })).nextRunAt).toBe(at(12, 7, 0));
  });

  it('has a finished run with a chat for the sample jobs that ran, one of them failed', async () => {
    const { jobs } = await call<AllJobsResponse>('list_all_jobs');
    const opened = [];
    for (const job of jobs) {
      const { supported, runs } = await call<JobRuns>('list_job_runs', { agentId: job.agentId, jobId: job.id });
      expect(supported).toBe(true);
      const run = runOfLastResult(job, runs);
      if (!run) continue;
      const session = await call<SessionSummary>('get_session', { agentId: job.agentId, sessionId: run.sessionId });
      expect(session.source).toBe('cron');
      opened.push(job.lastStatus);
    }
    expect(opened.sort()).toEqual(['error', 'ok', 'ok']);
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

    const blobs: Blob[] = [];
    URL.createObjectURL = (blob) => `blob:demo-${blobs.push(blob as Blob)}`;
    const sample = { agentId: 'agent-alpha', path: 'src/theme.ts', base: '/workspace/demo-app' };
    expect(await call('download_workspace_file', sample)).toEqual({ url: 'blob:demo-1', name: 'theme.ts' });
    expect(await blobs[0].text()).toBe(file.content);
    await expect(call('download_workspace_file', { ...sample, path: 'gone.ts' })).rejects.toThrow(
      'Preview mode',
    );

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

  describe('background tasks', () => {
    const listAll = (args: Record<string, unknown> = {}) =>
      call<BackgroundTaskList>('list_all_background_tasks', args);
    const output = (taskId: string, extra: Record<string, unknown> = {}) =>
      call<BackgroundTaskOutput>('get_background_task_output', { agentId: 'agent-alpha', taskId, ...extra });
    const control = (taskId: string, action: string, agentId = 'agent-alpha') =>
      call<BackgroundTaskControlResult>('control_background_task', { agentId, taskId, action });

    it('lists tasks across agents, running first, with a source per agent', async () => {
      const boot = await call<AppBootstrap>('get_app_bootstrap');
      const list = await listAll();
      expect(list.supported).toBe(true);
      expect(list.tasks.length).toBeGreaterThanOrEqual(4);
      expect(new Set(list.tasks.map((t) => t.agentId)).size).toBeGreaterThanOrEqual(2);

      const firstFinished = list.tasks.findIndex((t) => t.status === 'exited' || t.status === 'killed');
      expect(firstFinished).toBeGreaterThan(0);
      expect(list.tasks.slice(firstFinished).every((t) => t.status !== 'running')).toBe(true);

      for (const task of list.tasks) {
        const agent = boot.config.agents.find((a) => a.id === task.agentId);
        expect(agent).toBeDefined();
        expect(task).toMatchObject({ agentName: agent!.name, agentColor: agent!.color, hostId: agent!.hostId });
        expect(task.label).toBeTruthy();
        expect(task.elapsedSecs).toBeGreaterThan(0);
        expect(task.canStop).toBe(task.status === 'running');
      }
      const done = list.tasks.find((t) => t.status === 'exited')!;
      expect(done.exitCode).not.toBeNull();
      expect(done.exitedAt! - done.startedAt!).toBe(done.elapsedSecs);

      // One source per configured agent; the remote host's agent says why it has none.
      expect(list.sources.map((s) => s.agentId).sort()).toEqual(boot.config.agents.map((a) => a.id).sort());
      const unsupported = list.sources.filter((s) => !s.supported);
      expect(unsupported).toHaveLength(1);
      expect(unsupported[0]).toMatchObject({ reason: 'legacy_http_api', capabilities: { stop: false } });
      expect(unsupported[0].message).toMatch(/session connection/i);
      expect(list.tasks.some((t) => t.agentId === unsupported[0].agentId)).toBe(false);
    });

    it('narrows the list to one agent, one session, or running tasks only', async () => {
      const alpha = await call<BackgroundTaskList>('list_background_tasks', { agentId: 'agent-alpha' });
      expect(alpha.sources).toHaveLength(1);
      expect(alpha.tasks.length).toBeGreaterThanOrEqual(2);
      expect(alpha.tasks.every((t) => t.agentId === 'agent-alpha')).toBe(true);

      const session = await call<BackgroundTaskList>('list_background_tasks', {
        agentId: 'agent-alpha',
        sessionId: 'session-dark-mode',
      });
      expect(session.tasks.map((t) => t.sessionId)).toEqual(['session-dark-mode']);

      const running = await listAll({ includeExited: false });
      expect(running.tasks.length).toBeGreaterThan(0);
      expect(running.tasks.every((t) => t.status === 'running')).toBe(true);

      const remote = await call<BackgroundTaskList>('list_background_tasks', { agentId: 'agent-gamma' });
      expect(remote).toMatchObject({ supported: false, tasks: [] });
    });

    it('serves the tail of the output and then only what is new', async () => {
      const first = await output('proc_devserver001');
      expect(first).toMatchObject({ supported: true, found: true, status: 'running', reset: false, truncated: false });
      expect(first.output).toContain('VITE ready');
      expect(first.cursor).toBe(first.output.length);
      expect(first.task?.id).toBe('proc_devserver001');

      expect((await output('proc_devserver001', { since: first.cursor })).output).toBe('');

      vi.advanceTimersByTime(7_000);
      const next = await output('proc_devserver001', { since: first.cursor });
      expect(next.output.split('\n').filter(Boolean)).toHaveLength(2);
      expect(next.cursor).toBe(first.cursor + next.output.length);
      expect(next.reset).toBe(false);

      const short = await output('proc_devserver001', { tailLines: 1 });
      expect(short.output.split('\n').filter(Boolean)).toHaveLength(1);
      expect(short.truncated).toBe(true);

      // A cursor the task never reached starts over from the tail.
      const stale = await output('proc_devserver001', { since: 10_000_000 });
      expect(stale.reset).toBe(true);
      expect(stale.output).toContain('VITE ready');
    });

    it('keeps a bounded amount of output for a task that runs for a long time', async () => {
      const first = await output('proc_devserver001');
      vi.advanceTimersByTime(6 * 60 * 60 * 1000);
      const later = await output('proc_devserver001', { since: first.cursor });
      expect(later.reset).toBe(true);
      expect(later.truncated).toBe(true);
      expect(later.output.length).toBeLessThan(13_000);
      expect(later.cursor).toBeGreaterThan(first.cursor);
    });

    it('pauses and resumes a task, and its output stands still in between', async () => {
      const paused = await control('proc_devserver001', 'pause');
      expect(paused).toMatchObject({ ok: true, code: 'paused', status: 'paused' });
      expect(paused.task).toMatchObject({ canPause: false, canResume: true, canStop: true });
      expect(await control('proc_devserver001', 'pause')).toMatchObject({ ok: true, code: 'already_paused' });

      const before = await output('proc_devserver001');
      vi.advanceTimersByTime(60_000);
      expect((await output('proc_devserver001', { since: before.cursor })).output).toBe('');
      expect((await listAll()).tasks.find((t) => t.id === 'proc_devserver001')?.status).toBe('paused');

      expect(await control('proc_devserver001', 'resume')).toMatchObject({ ok: true, code: 'resumed', status: 'running' });
      expect(await control('proc_devserver001', 'resume')).toMatchObject({ ok: true, code: 'not_paused' });
      vi.advanceTimersByTime(4_000);
      const after = await output('proc_devserver001', { since: before.cursor });
      expect(after.output.split('\n').filter(Boolean)).toHaveLength(1);
    });

    it('stops a task and reports the refusals', async () => {
      const stopped = await control('proc_checkout0002', 'stop');
      expect(stopped).toMatchObject({ ok: true, code: 'stopped', status: 'killed' });
      expect(stopped.task).toMatchObject({ canStop: false, exitCode: -15, completionReason: 'killed' });
      expect(await control('proc_checkout0002', 'stop')).toMatchObject({ ok: true, code: 'already_exited' });
      expect(await control('proc_checkout0002', 'pause')).toMatchObject({ ok: false, code: 'already_exited' });

      const list = await listAll();
      expect(list.tasks.find((t) => t.id === 'proc_checkout0002')?.status).toBe('killed');
      const frozen = await output('proc_checkout0002');
      vi.advanceTimersByTime(30_000);
      expect((await output('proc_checkout0002', { since: frozen.cursor })).output).toBe('');

      expect(await control('proc_docsbuild003', 'pause', 'agent-beta')).toMatchObject({
        ok: false,
        code: 'unsupported',
        status: 'running',
      });
      expect(await control('proc_missing', 'stop')).toMatchObject({ ok: false, found: false, code: 'not_found', task: null });
      expect(await output('proc_missing')).toMatchObject({ found: false, status: 'not_found', output: '' });
      // A task is addressed through its own agent only.
      expect(await control('proc_docsbuild003', 'stop')).toMatchObject({ found: false, code: 'not_found' });
      expect(await control('proc_devserver001', 'stop', 'agent-gamma')).toMatchObject({
        supported: false,
        ok: false,
        reason: 'legacy_http_api',
      });
      await expect(control('proc_devserver001', 'restart')).rejects.toThrow(/stopped, paused or resumed/);
    });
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
      'get_account_usage',
      'check_usage_source',
      'get_host_gpus',
      'set_active_session_hint',
      'get_restart_resume_state',
      'run_restart_resume',
    ];
    expect(previewCommandNames()).toEqual(expect.arrayContaining(startup));
  });

  it('returns single-host health and rejects unknown host ids', async () => {
    const all = await call<Array<{ hostId: string; online: boolean; latencyMs: number }>>('get_hosts_health');
    expect(all.length).toBeGreaterThan(0);
    const first = await call<{ hostId: string; online: boolean; latencyMs: number }>('get_host_health', {
      hostId: all[0].hostId,
    });
    expect(first).toEqual(all[0]);
    await expect(call('get_host_health', { hostId: 'host-missing' })).rejects.toThrow(
      /unknown host id 'host-missing'/,
    );
  });

  it('supplies per-host GPU fixtures and omits unknown hosts', async () => {
    const local = await call<GpuDevice[]>('get_host_gpus', { hostId: 'host-local' });
    const remote = await call<GpuDevice[]>('get_host_gpus', { hostId: 'host-studio' });
    expect(local).toHaveLength(1);
    expect(local[0].utilization).toBe(13);
    expect(remote).toHaveLength(2);
    expect(remote[1].memoryUsedBytes / remote[1].memoryTotalBytes).toBeGreaterThan(0.95);
    expect(await call('get_host_gpus', { hostId: 'unknown-host' })).toEqual([]);
  });

  it('handles restart-resume commands quietly in Preview mode', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});
    await expect(
      call('set_active_session_hint', { agentId: 'agent-alpha', sessionId: 'session-dark-mode' }),
    ).resolves.toBeNull();
    await expect(call('get_restart_resume_state')).resolves.toBeNull();
    await expect(call('run_restart_resume')).resolves.toBeNull();
    expect(info).not.toHaveBeenCalled();
    info.mockRestore();
  });

  it('serves computer-use tool routes with generic MCP scopes and emits routed events on tool replies', async () => {
    const routes = await call<{
      bridgeAvailable: boolean;
      supported: boolean;
      computerUse: { enabled: boolean; model: string | null; mcpServers: string[] } | null;
      availableScopes: { mcpServers: Array<{ name: string; enabled: boolean }> };
    }>('get_agent_tool_routes', { agentId: 'agent-alpha' });
    expect(routes.bridgeAvailable).toBe(true);
    expect(routes.supported).toBe(true);
    expect(routes.computerUse?.enabled).toBe(true);
    expect(routes.availableScopes.mcpServers.map((s) => s.name)).toContain('browser-tools');

    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });
    await call('send_turn', {
      agentId: 'agent-alpha',
      request: { body: { session_id: 'session-dark-mode' }, text: 'Open the browser settings' },
    });
    await vi.runAllTimersAsync();

    expect(
      events.some((e) => (e.frame?.json as { event?: string })?.event === 'model.route'),
    ).toBe(true);
    const modelEvents = await call<{ events: Array<{ kind?: string; route?: string }> }>(
      'get_session_model_events',
      { agentId: 'agent-alpha', sessionId: 'session-dark-mode' },
    );
    expect(modelEvents.events.some((e) => e.kind === 'routed' && e.route === 'computer_use')).toBe(
      true,
    );
  });

  it('answers a message that asks for a fallback on a backup model and records the switch', async () => {
    const events: RunStreamPayload[] = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://run-event') events.push(payload as RunStreamPayload);
    });
    await call('send_turn', {
      agentId: 'agent-alpha',
      request: { body: { session_id: 'session-dark-mode' }, text: 'Show me a fallback' },
    });
    await vi.runAllTimersAsync();

    const modelEvents = await call<{
      events: Array<{ kind?: string; from: { model: string }; to: { model: string }; reason: string }>;
    }>('get_session_model_events', { agentId: 'agent-alpha', sessionId: 'session-dark-mode' });
    const fallback = modelEvents.events.find((e) => e.kind === 'fallback')!;
    expect(fallback.to.model).not.toBe(fallback.from.model);
    expect(fallback.reason).toContain('could not respond (request timeout: Connection error.); using');
    const completed = events
      .map((e) => e.frame?.json as { event?: string; runtime?: { model?: string; requested?: { model?: string } } })
      .find((json) => json?.event === 'run.completed')!;
    expect(completed.runtime?.model).toBe(fallback.to.model);
    expect(completed.runtime?.requested?.model).toBe(fallback.from.model);
  });

  it('continues a finished sample sub-agent on the same subagentId and streams lifecycle events', async () => {
    const subEvents: Array<{ agentId: string; sessionId: string; event: Record<string, unknown> }> = [];
    connectPreviewEvents((name, payload) => {
      if (name === 'iris://subagent-event') {
        subEvents.push(payload as { agentId: string; sessionId: string; event: Record<string, unknown> });
      }
    });

    const initial = await call<{ supported: boolean; subagents: Array<{ subagentId: string; status: string; live: boolean }> }>(
      'list_session_subagents',
      { agentId: 'agent-alpha', sessionId: 'session-dark-mode' },
    );
    expect(initial.supported).toBe(true);
    expect(initial.subagents.length).toBeGreaterThanOrEqual(1);
    const workerId = initial.subagents[0].subagentId;
    expect(initial.subagents[0].status).toBe('completed');
    expect(initial.subagents[0].live).toBe(false);

    const dispatched = await call<{ status: string; subagentId: string; delegationId?: string; text: string }>(
      'continue_subagent',
      {
        agentId: 'agent-alpha',
        sessionId: 'session-dark-mode',
        subagentId: workerId,
        text: 'Yes, check high-contrast tokens too',
      },
    );
    expect(dispatched.status).toBe('dispatched');
    expect(dispatched.subagentId).toBe(workerId);
    expect(dispatched.delegationId).toBeTruthy();

    // Continuing a worker that is already running is rejected.
    const whileLive = await call<{ status: string; reason?: string }>('continue_subagent', {
      agentId: 'agent-alpha',
      sessionId: 'session-dark-mode',
      subagentId: workerId,
      text: 'Second prompt',
    });
    expect(whileLive.status).toBe('rejected');
    expect(whileLive.reason).toContain('still running');

    await vi.runAllTimersAsync();

    expect(subEvents.map((e) => e.event.event)).toEqual([
      'subagent.spawn_requested',
      'subagent.start',
      'subagent.tool',
      'subagent.complete',
    ]);
    expect(subEvents.every((e) => e.event.subagent_id === workerId)).toBe(true);

    const transcript = await call<{ available: boolean; running: boolean; messages: Array<{ role: string; content: string }> }>(
      'get_subagent_transcript',
      { agentId: 'agent-alpha', sessionId: 'session-dark-mode', subagentId: workerId },
    );
    expect(transcript.available).toBe(true);
    expect(transcript.running).toBe(false);
    expect(transcript.messages.some((m) => m.role === 'user' && m.content.includes('high-contrast'))).toBe(true);
    expect(transcript.messages[transcript.messages.length - 1].role).toBe('assistant');
  });

  it('scopes native session links and watch_session to the sub-agent fixture without marking sample chats as older API chats', async () => {
    const links = await call<SessionLinkStatus[]>('get_session_links');
    expect(links.find((l) => l.agentId === 'agent-alpha')).toMatchObject({ mode: 'session', state: 'connected' });
    expect(links.find((l) => l.agentId === 'agent-beta')).toMatchObject({ mode: 'api', state: 'off' });
    expect(links.find((l) => l.agentId === 'agent-gamma')).toMatchObject({ mode: 'api', state: 'off' });

    expect(await call<boolean>('watch_session', { agentId: 'agent-alpha', sessionId: 'session-dark-mode' })).toBe(true);
    expect(await call<boolean>('watch_session', { agentId: 'agent-alpha', sessionId: 'session-flaky-checkout' })).toBe(false);
    expect(await call<boolean>('watch_session', { agentId: 'agent-beta', sessionId: 'session-migration-guide' })).toBe(false);
    expect(await call<boolean>('watch_session', { agentId: 'agent-gamma', sessionId: 'session-ingest-triage' })).toBe(false);

    const connectionAgents = sessionConnectionAgents(links);
    const sessions = await listSessions();
    expect(sessions.some((s) => isOlderApiChat(s, connectionAgents))).toBe(false);
  });

  it('loads all major demo screens without missing-command warnings or unhandled rejections', async () => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {});

    try {
      const boot = await call<AppBootstrap>('get_app_bootstrap');
      const sessions = await listSessions();
      const dark = sessions.find((s) => s.id === 'session-dark-mode')!;

      // Switching sessions across all hosts and agents
      for (const session of sessions) {
        await call('get_session_messages', { agentId: session.agentId, sessionId: session.id, limit: 200 });
        await call('get_session_metrics', { agentId: session.agentId, sessionId: session.id });
        await call('get_session_model_events', { agentId: session.agentId, sessionId: session.id });
        await call('list_session_subagents', { agentId: session.agentId, sessionId: session.id });
        await call('list_background_tasks', { agentId: session.agentId, sessionId: session.id, includeExited: true });
      }

      // Waiting List & multi-host Approvals
      const approvals = await call<{ approvals: Array<{ hostId: string }> }>('list_pending_approvals');
      expect(new Set(approvals.approvals.map((a) => a.hostId)).size).toBeGreaterThanOrEqual(2);

      // Schedules & run history
      const jobs = await call<AllJobsResponse>('list_all_jobs');
      expect(jobs.jobs.length).toBeGreaterThan(0);
      await call<JobRuns>('list_job_runs', { agentId: jobs.jobs[0].agentId, jobId: jobs.jobs[0].id });

      // Files, Changes, Diff & Artifacts preview
      await call('list_workspace_dir', { agentId: dark.agentId, path: '/workspace/demo-app' });
      await call('workspace_git_status', { agentId: dark.agentId, path: '/workspace/demo-app' });
      const changes = await call<{ status: string; files: Array<{ path: string }> }>('get_session_changes', {
        agentId: dark.agentId,
        cwd: '/workspace/demo-app',
      });
      expect(changes.status).toBe('ok');
      const diff = await call<{ status: string; diff: string | null }>('get_session_change_diff', {
        agentId: dark.agentId,
        root: '/workspace/demo-app',
        path: 'src/theme.ts',
      });
      expect(diff.status).toBe('ok');
      expect(diff.diff).toContain('ThemeChoice');
      await call('preview_workspace_file', {
        agentId: dark.agentId,
        path: 'src/theme.ts',
        base: '/workspace/demo-app',
      });
      await call('get_project_note', { projectId: 'demo-app' });

      // Agents & Compare (>= 2 sub-agents on session-dark-mode)
      const subagents = await call<{ subagents: Array<{ subagentId: string }> }>('list_session_subagents', {
        agentId: dark.agentId,
        sessionId: dark.id,
      });
      expect(subagents.subagents.length).toBeGreaterThanOrEqual(2);
      for (const worker of subagents.subagents) {
        await call('get_subagent_transcript', {
          agentId: dark.agentId,
          sessionId: dark.id,
          subagentId: worker.subagentId,
        });
        await call('get_subagent_tail', {
          agentId: dark.agentId,
          sessionId: dark.id,
          subagentId: worker.subagentId,
        });
      }

      // Settings (all browser sections including Updates & about)
      await call('settings_get_workspace');
      await call('get_provider_auth', { agentId: dark.agentId });
      await call('get_agent_models_bundle', { agentIds: boot.config.agents.map((a) => a.id) });
      await call('custom_endpoints', { agentId: dark.agentId, request: { action: 'list' } });
      await call('local_model_runtime', { agentId: dark.agentId, request: { action: 'list' } });
      await call('voice_live', { agentId: dark.agentId, action: 'status' });
      await call('sandboxes_list');
      await call('check_app_updates', { channel: 'stable' });
      await call('get_deploy_status');
      expect(await call('browser_leftovers')).toBeNull();
      expect(await call('browser_leftovers_delete')).toBeNull();
      expect(await call('interrupt_gateway_restart')).toMatchObject({ action: 'noop' });
      expect(await call('list_announced_turns')).toEqual([]);
      expect(await call('answer_run_question', { agentId: dark.agentId, runId: 'r1', body: {} })).toEqual({ ok: true });

      // Search (Ctrl+K)
      for (const agent of boot.config.agents) {
        await call('search_messages', { agentId: agent.id, query: 'dark mode' });
      }
      await call('search_project_files', { agentId: dark.agentId, root: '/workspace/demo-app', query: 'theme' });
      expect(
        await call('check_workspace_files', {
          agentId: dark.agentId,
          root: '/workspace/demo-app',
          paths: ['README.md', 'does-not-exist.md'],
        }),
      ).toEqual([{ status: 'found', path: 'README.md' }, { status: 'missing' }]);

      expect(info).not.toHaveBeenCalled();
    } finally {
      info.mockRestore();
    }
  });

  it('accounts for every invokeCommand call in src so demo screens never silently reject', async () => {
    interface NodeFsLike {
      readFileSync: (path: URL, encoding: 'utf8') => string;
      readdirSync: (path: URL, options: { withFileTypes: true }) => Array<{
        name: string;
        isDirectory: () => boolean;
      }>;
    }
    const fsModuleId = 'node:fs';
    const fs = (await import(/* @vite-ignore */ fsModuleId)) as NodeFsLike;
    const srcRoot = new URL('../../', import.meta.url);
    const invoked = new Set<string>();
    const invokePattern = /invokeCommand(?:<[^>]*>)?\(\s*['"]([a-z0-9_]+)['"]/g;

    const walk = (dir: URL) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.isDirectory()) {
          if (entry.name === 'preview') continue;
          walk(new URL(`${entry.name}/`, dir));
          continue;
        }
        if (
          (!entry.name.endsWith('.ts') && !entry.name.endsWith('.svelte')) ||
          entry.name.includes('.test.')
        ) {
          continue;
        }
        const text = fs.readFileSync(new URL(entry.name, dir), 'utf8');
        for (const match of text.matchAll(invokePattern)) {
          invoked.add(match[1]);
        }
      }
    };
    walk(srcRoot);

    // Commands intentionally omitted from Preview mode because they are desktop-only,
    // gated off by Preview capabilities, or only used on web SSE reconnects.
    const intentionallyUnavailableInPreview = new Set([
      // Desktop-only (gated on isTauriRuntime())
      'attachments_capture',
      'attachments_capture_targets',
      'attachments_read_clipboard',
      'attachments_stage_paths',
      'create_html_preview_url',
      'get_web_access',
      'open_config_folder',
      'open_local_media',
      'open_page_in_browser',
      'open_web_link',
      'open_workspace_folder',
      'reveal_download',
      'save_text_file',
      'set_web_access',
      'show_main_window',
      'show_toast',
      'toast_access',
      'web_access_new_code',
      'web_access_remove_devices',
      'web_access_remove_private_address',
      'web_access_rename_device',
      'web_access_set_start_at_login',
      'web_access_set_up_private_address',
      'withdraw_toasts',
      // Browser upload/staging (disabled when attachments_capabilities.uploads === false)
      'attachments_preview',
      'attachments_stage_text',
      'attachments_upload',
      // Provider login/key writes (disabled in previewProviderAuth())
      'cancel_provider_login',
      'poll_provider_login',
      'set_provider_api_key',
      'start_provider_login',
      // Delegation backend switch (disabled when get_delegation_routing.supported === false)
      'set_delegation_backend',
      // Web SSE reconnect catch-up (Preview opens no EventSource)
      'missed_run_events',
    ]);

    const handled = new Set(previewCommandNames());
    const unaccounted = [...invoked]
      .filter((cmd) => !handled.has(cmd) && !intentionallyUnavailableInPreview.has(cmd))
      .sort();
    expect(unaccounted).toEqual([]);
  });
});

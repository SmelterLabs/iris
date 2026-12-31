import { expect, it } from 'vitest';
import { createInitialRunState } from './runs';
import type {
  ActiveRunState,
  AgentConfig,
  GatewayPendingApproval,
  HostConfig,
  HostHealthStatus,
  JobRecord,
  RunApprovalRequest,
} from './types';
import {
  failedItems,
  formatHostAgent,
  goneNote,
  mergeApprovalSnapshot,
  nextRows,
  summarizeApprovalCoverage,
  unseenNotes,
  waitingItems,
  type ChatTarget,
  type ExternalApprovalRecord,
} from './waitingList';

const labelOf = (chat: ChatTarget) => ({
  title: `Chat ${chat.id}`, agentName: 'Alpha', projectName: 'Demo App', hostId: 'host-local', archived: chat.id === 'archived',
});
const approval = (requestId: string | null, expiresAt: number | null): RunApprovalRequest => ({
  runId: 'r', requestId, tool: 'terminal', command: 'ls', description: null, reason: null, choices: ['once', 'deny'], expiresAt,
});
const run = (id: string, change: Partial<ActiveRunState>): ActiveRunState => ({
  ...createInitialRunState({ runId: `run-${id}`, agentId: 'agent-alpha', sessionId: id, userText: '' }), ...change,
});
const question = (askedAt: number, timeoutSec: number | null) => ({
  runId: 'r', requestId: 'q', executionGeneration: 1, question: 'Which one?', choices: [], multiSelect: false, timeoutSec, askedAt,
});

it('lists approvals and questions of every kind of turn, the soonest deadline first', () => {
  const items = waitingItems(
    [
      run('late', { status: 'waiting_for_approval', pendingApproval: approval('a', 9000), queuedApprovals: [approval('b', 9500)] }),
      run('asks', { status: 'running', pendingQuestion: question(1000, 2) }),
      run('works', { status: 'running' }),
      run('done', { status: 'completed', pendingQuestion: question(1000, 2) }),
    ],
    [
      { chat: { agentId: 'agent-gamma', id: 'elsewhere' }, approval: approval('c', null), more: 0 },
      { chat: { agentId: 'agent-gamma', id: 'soon' }, approval: approval('d', 500), more: 2 },
    ],
    labelOf,
  );
  expect(items.map((i) => [i.chat.id, i.kind, i.deadline, i.more])).toEqual([
    ['soon', 'approval', 500, 2], ['asks', 'question', 3000, 0], ['late', 'approval', 9000, 1], ['elsewhere', 'approval', null, 0],
  ]);
  expect(items[0]).toMatchObject({ title: 'Chat soon', where: 'Alpha · Demo App' });
});

it('counts a turn that only says it waits once when the gateway also lists its approval', () => {
  const waits = run('one', { status: 'waiting_for_approval', pendingApproval: null });
  expect(waitingItems([waits], [], labelOf)).toHaveLength(1);
  const listed = { chat: { agentId: 'agent-alpha', id: 'one' }, approval: approval('x', null), more: 0 };
  expect(waitingItems([waits], [listed], labelOf).map((i) => i.approval?.requestId)).toEqual(['x']);
});

it('lists failed chats and jobs with the reason, and nothing that ended well', () => {
  const job = (id: string, change: Partial<JobRecord>) => ({
    id, hostId: 'host-local', agentId: 'agent-alpha', agentName: 'Alpha', name: `Job ${id}`, enabled: true,
    state: 'scheduled', lastRunAt: '2026-01-02T03:50:00Z', ...change,
  }) as JobRecord;
  const items = failedItems(
    [
      run('bad', { status: 'failed', error: 'No credits left.', endedAt: 1 }),
      run('fine', { status: 'completed' }),
      run('stopped', { status: 'cancelled' }),
      run('archived', { status: 'failed', error: 'Old.' }),
    ],
    [job('ok', { lastStatus: 'ok' }), job('broken', { lastStatus: 'error', lastError: 'Log not found' })],
    labelOf,
  );
  expect(items.map((i) => [i.title, i.where, i.reason])).toEqual([
    ['Job broken', 'Alpha · scheduled job', 'Log not found'], ['Chat bad', 'Alpha · Demo App', 'No credits left.'],
  ]);
});

it('names every host it cannot see', () => {
  const hosts = ['one', 'two', 'three', 'four'].map((id) => ({ id, name: id })) as HostConfig[];
  const health = [
    { hostId: 'one', online: true, status: 'ok' }, { hostId: 'two', online: false, status: 'offline' },
    { hostId: 'three', online: true, status: 'ok' }, { hostId: 'four', online: false, status: 'connecting' },
  ] as HostHealthStatus[];
  const errors = [
    { hostId: 'two', agentId: 'b', agentName: 'B', message: '' }, { hostId: 'three', agentId: 'c', agentName: 'C', message: '' },
  ];
  const notes = unseenNotes({ hosts, health, errors, loading: false, unread: false });
  expect(notes).toHaveLength(3);
  expect(notes[0]).toMatch(/^two is offline\./);
  expect(notes[1]).toMatch(/^four is still connecting\./);
  expect(notes[2]).toMatch(/^Not everything on three could be read/);
  expect(unseenNotes({ hosts: hosts.slice(0, 1), health, errors: [], loading: false, unread: false })).toEqual([]);
  expect(unseenNotes({ hosts, health, errors, loading: true, unread: false })).toEqual(['Checking what is waiting…']);
  expect(unseenNotes({ hosts: [], health: [], errors: [], loading: false, unread: true })).toHaveLength(1);
});

it('keeps a request that is gone in its place', () => {
  const [a, b, c] = waitingItems([], ['a', 'b', 'c'].map((id, i) => ({
    chat: { agentId: 'agent-alpha', id }, approval: approval(id, 1000 * (i + 1)), more: 0,
  })), labelOf);
  const rows = nextRows([], [a, b, c]);
  const after = nextRows(rows, [a, c]);
  expect(after.map((r) => [r.item.chat.id, r.settled])).toEqual([['a', false], ['b', true], ['c', false]]);
  expect(nextRows(after, [c]).map((r) => [r.item.chat.id, r.settled])).toEqual([['a', true], ['b', true], ['c', false]]);
  expect(goneNote(b, true, 2000)).toContain('continued without running');
  expect(goneNote({ ...b, deadline: null, approval: approval('b', null) }, true, 0)).toContain('answered in another app');
  // A host that went away answered nothing.
  expect(goneNote(b, false, 0)).toContain('cannot say');
});

it('formats host › agent unambiguously for multi-host waiting and failed items', () => {
  expect(formatHostAgent('Workstation', 'Primary')).toBe('Workstation › Primary');
  expect(formatHostAgent('', 'Primary')).toBe('Primary');

  const multiLabel = (chat: ChatTarget) => ({
    title: `Chat ${chat.id}`,
    agentName: 'Primary',
    hostName: chat.agentId === 'a-local' ? 'Workstation' : 'Lab Server',
    projectName: 'Demo',
    hostId: chat.agentId === 'a-local' ? 'h-local' : 'h-lab',
    archived: false,
  });
  const items = waitingItems(
    [],
    [
      { chat: { agentId: 'a-local', id: 's1' }, approval: approval('r1', 1000), more: 0 },
      { chat: { agentId: 'a-lab', id: 's2' }, approval: approval('r2', 2000), more: 0 },
    ],
    multiLabel,
  );
  expect(items.map((i) => i.where)).toEqual([
    'Workstation › Primary · Demo',
    'Lab Server › Primary · Demo',
  ]);

  const job = {
    id: 'j1', hostId: 'h-lab', agentId: 'a-lab', agentName: 'Primary', name: 'Nightly', enabled: true,
    state: 'scheduled', lastRunAt: '2026-01-02T03:50:00Z', lastStatus: 'error', lastError: 'Boom',
  } as JobRecord;
  const failed = failedItems([], [job], multiLabel, (hostId) => (hostId === 'h-lab' ? 'Lab Server' : 'Workstation'));
  expect(failed[0].where).toBe('Lab Server › Primary · scheduled job');
});

it('preserves stale rows when a profile fails on refresh and recovers once verified again', () => {
  const agents = [
    { id: 'a-alpha', hostId: 'h-local' },
    { id: 'a-beta', hostId: 'h-local' },
  ];
  const ext = (agentId: string, requestId: string): GatewayPendingApproval => ({
    agentId, hostId: 'h-local', sessionId: `sess-${requestId}`, runId: null, requestId,
    executionGeneration: 1, tool: 'terminal', command: 'ls', description: null, reason: null, choices: ['once', 'deny'],
  });

  // Initial verified snapshot: both profiles have an approval.
  const initial = mergeApprovalSnapshot({
    previousRecords: [],
    previousCoverage: {},
    scopeAgentIds: ['a-alpha', 'a-beta'],
    agents,
    incomingApprovals: [ext('a-alpha', 'r1'), ext('a-beta', 'r2')],
    incomingCoverage: [
      { agentId: 'a-alpha', hostId: 'h-local', status: 'current' },
      { agentId: 'a-beta', hostId: 'h-local', status: 'current' },
    ],
  });
  expect(initial.records.map((r) => [r.approval.requestId, r.stale])).toEqual([['r1', false], ['r2', false]]);

  // Partial failure: a-alpha fails (unavailable), a-beta succeeds with a new approval r3.
  const partial = mergeApprovalSnapshot({
    previousRecords: initial.records,
    previousCoverage: initial.coverage,
    scopeAgentIds: ['a-alpha', 'a-beta'],
    agents,
    incomingApprovals: [ext('a-beta', 'r3')],
    incomingCoverage: [
      { agentId: 'a-alpha', hostId: 'h-local', status: 'unavailable', detail: 'rpc timeout' },
      { agentId: 'a-beta', hostId: 'h-local', status: 'current' },
    ],
  });
  expect(partial.records.map((r) => [r.approval.requestId, r.stale, r.staleDetail])).toEqual([
    ['r1', true, 'rpc timeout'],
    ['r3', false, null],
  ]);
  expect(partial.coverage['a-alpha'].status).toBe('stale');
  expect(partial.coverage['a-beta'].status).toBe('current');

  // Recovery: a-alpha succeeds and is verified empty -> stale row is now cleanly retired.
  const recovered = mergeApprovalSnapshot({
    previousRecords: partial.records,
    previousCoverage: partial.coverage,
    scopeAgentIds: ['a-alpha', 'a-beta'],
    agents,
    incomingApprovals: [ext('a-beta', 'r3')],
    incomingCoverage: [
      { agentId: 'a-alpha', hostId: 'h-local', status: 'current' },
      { agentId: 'a-beta', hostId: 'h-local', status: 'current' },
    ],
  });
  expect(recovered.records.map((r) => [r.approval.requestId, r.stale])).toEqual([['r3', false]]);
  expect(recovered.coverage['a-alpha'].status).toBe('current');
});

it('distinguishes unsupported HTTP hosts from current empty and partial-coverage failures', () => {
  const hosts = [
    { id: 'h-local', name: 'Workstation', baseUrl: 'http://127.0.0.1:8642', secretRef: '' },
    { id: 'h-http', name: 'Legacy Box', baseUrl: 'http://10.0.0.2:8642', secretRef: '' },
  ] as HostConfig[];
  const agents = [
    { id: 'a-alpha', hostId: 'h-local', name: 'Primary', color: '#fff', profile: null, defaultProject: null },
    { id: 'a-beta', hostId: 'h-local', name: 'Research', color: '#fff', profile: 'research', defaultProject: null },
    { id: 'a-http', hostId: 'h-http', name: 'Primary', color: '#fff', profile: null, defaultProject: null },
  ] as AgentConfig[];
  const health = hosts.map((h) => ({ hostId: h.id, name: h.name, online: true, status: 'ok' })) as HostHealthStatus[];

  // Verified empty on Workstation, unsupported on Legacy Box.
  const clean = summarizeApprovalCoverage({
    hosts,
    agents,
    health,
    coverage: {
      'a-alpha': { agentId: 'a-alpha', hostId: 'h-local', status: 'current' },
      'a-beta': { agentId: 'a-beta', hostId: 'h-local', status: 'current' },
      'a-http': { agentId: 'a-http', hostId: 'h-http', status: 'unsupported' },
    },
    unread: false,
  });
  expect(clean.partialWarning).toBeNull();
  expect(clean.unsupportedNotes).toEqual([
    'Legacy Box has no Iris bridge plugin — only in-chat approvals are shown.',
  ]);

  // Partial failure with stale rows on Workstation › Research.
  const stale = summarizeApprovalCoverage({
    hosts,
    agents,
    health,
    coverage: {
      'a-alpha': { agentId: 'a-alpha', hostId: 'h-local', status: 'current' },
      'a-beta': { agentId: 'a-beta', hostId: 'h-local', status: 'stale', detail: 'timeout' },
      'a-http': { agentId: 'a-http', hostId: 'h-http', status: 'unsupported' },
    },
    unread: false,
  });
  expect(stale.hasStaleApprovals).toBe(true);
  expect(stale.partialWarning).toContain('Workstation › Research');
  expect(stale.partialWarning).toContain('stale');

  // Verify ExternalApprovalRecord type import stays exercised
  const sample: ExternalApprovalRecord[] = [];
  expect(sample).toHaveLength(0);
});

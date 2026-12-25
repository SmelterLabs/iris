import { expect, it } from 'vitest';
import { createInitialRunState } from './runs';
import type { ActiveRunState, HostConfig, HostHealthStatus, JobRecord, RunApprovalRequest } from './types';
import { failedItems, goneNote, nextRows, unseenNotes, waitingItems, type ChatTarget } from './waitingList';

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

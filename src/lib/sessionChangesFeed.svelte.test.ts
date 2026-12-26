// @vitest-environment jsdom
/**
 * What the feed of the Changes and Environment tabs works out and reads while a turn runs. The
 * context is replaced on every streamed event, as the app does it: a new run object from the
 * reducer, and a new session with the state of that run laid over it.
 */
import { flushSync } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChangedFile, SessionChanges } from './changes';
import type { ChangesApi } from './changesIpc';
import type { RightRailContext, SessionHistoryFiles } from './rightRailTabs';
import { applyRunStreamPayload, createInitialRunState } from './runs';
import * as sessionChanges from './sessionChanges';
import { createSessionChangesFeed } from './sessionChangesFeed.svelte';
import { overlayRunOnSession } from './sessionStatus';
import type { ActiveRunState, SessionSummary } from './types';

vi.mock('./sessionChanges', { spy: true });

const SESSION = {
  id: 'session-1',
  agentId: 'agent-alpha',
  cwd: '/workspace/demo-app',
  status: 'idle',
} as SessionSummary;

function listing(...paths: string[]): SessionChanges {
  const file = (path: string): ChangedFile => ({
    path, oldPath: null, kind: 'modified', staged: false, added: 1, deleted: 0, binary: false,
  });
  return {
    status: 'ok', root: '/workspace/demo-app', branch: 'main', files: paths.map(file),
    truncated: false, local: true, reason: null,
  };
}

let stop: () => void = () => {};

/** A feed over a chat whose turn the test streams, with a git that answers when it is told to. */
function open(options: { active?: boolean } = {}) {
  const chat = $state({
    active: options.active ?? true,
    session: SESSION,
    run: null as ActiveRunState | null,
  });
  const history: SessionHistoryFiles = { sessionKey: 'agent-alpha:session-1', files: [], callIds: new Set() };
  const reads: Array<{ cwd: string | null; answer: (changes: SessionChanges) => void; fail: () => void }> = [];
  const api = {
    loadChanges: (_agentId, cwd) =>
      new Promise((resolve, reject) => reads.push({ cwd, answer: resolve, fail: () => reject(new Error('no git')) })),
  } as Partial<ChangesApi> as ChangesApi;

  let feed!: ReturnType<typeof createSessionChangesFeed>;
  stop = $effect.root(() => {
    const context = $derived<RightRailContext>({
      session: overlayRunOnSession(chat.session, chat.run),
      activeRun: chat.run,
      sessionHistoryFiles: history,
    });
    feed = createSessionChangesFeed({
      context: () => context,
      active: () => chat.active,
      wantsHistory: () => true,
      api: () => api,
    });
    // The tabs show the rows also while another tab covers them.
    $effect(() => void feed.sessionRows);
  });
  flushSync();

  let seq = 0;
  function event(json: Record<string, unknown>) {
    chat.run ??= createInitialRunState({ runId: 'run-1', agentId: 'agent-alpha', sessionId: 'session-1', userText: 'Go' });
    seq += 1;
    chat.run = applyRunStreamPayload(chat.run, {
      agentId: 'agent-alpha', runId: 'run-1', kind: 'frame', error: null,
      frame: { id: String(seq), event: null, data: '', json: { ...json, seq } },
    });
    flushSync();
  }
  return {
    chat,
    feed,
    reads,
    event,
    startEdit: (path: string) =>
      event({ event: 'tool.started', tool: 'patch', tool_call_id: path, preview: JSON.stringify({ path }) }),
    endEdit: (path: string) => event({ event: 'tool.completed', tool: 'patch', tool_call_id: path }),
    rows: () => feed.sessionRows.map((row) => `${row.path} ${sessionChanges.sessionRowTag(row) || row.source}`),
    async settle() {
      for (let i = 0; i < 5; i += 1) {
        await Promise.resolve();
        flushSync();
      }
    },
  };
}

beforeEach(() => vi.clearAllMocks());
afterEach(() => stop());

describe('while a reply streams', () => {
  const work = () => [
    vi.mocked(sessionChanges.extractSessionFilesFromRun).mock.calls.length,
    vi.mocked(sessionChanges.completedMutatingToolCount).mock.calls.length,
    vi.mocked(sessionChanges.mergeSessionTouchedFiles).mock.calls.length,
    vi.mocked(sessionChanges.reconcileSessionChanges).mock.calls.length,
  ];

  for (const active of [true, false]) {
    it(`a streamed word works nothing out again ${active ? 'on screen' : 'behind another tab'}`, async () => {
      const t = open();
      t.startEdit('src/a.ts');
      t.endEdit('src/a.ts');
      t.reads.at(-1)!.answer(listing('src/a.ts', 'README.md'));
      await t.settle();
      t.chat.active = active;
      t.event({ event: 'message.delta', delta: 'First ' });
      expect(t.rows()).toEqual(['src/a.ts git']);

      const before = work();
      const run = t.chat.run;
      for (let i = 0; i < 100; i += 1) {
        t.event({ event: 'message.delta', delta: 'word ' });
        t.event({ event: 'reasoning.delta', delta: 'thought ' });
      }
      expect(t.chat.run).not.toBe(run);
      expect(work()).toEqual(before);
    });
  }

  it('shows a new edit at once, before git was asked, and drops a failed one', async () => {
    const t = open();
    t.reads[0].answer(listing());
    await t.settle();
    t.event({ event: 'message.delta', delta: 'Now the file. ' });
    t.startEdit('src/a.ts');
    expect(t.rows()).toEqual(['src/a.ts updating…']);
    expect(t.reads).toHaveLength(1);

    t.startEdit('src/b.ts');
    t.event({ event: 'tool.failed', tool: 'patch', tool_call_id: 'src/b.ts' });
    expect(t.rows()).toEqual(['src/a.ts updating…']);
  });

  it('matches the files again when the folder of the chat changes', async () => {
    const t = open();
    t.startEdit('src/a.ts');
    t.reads[0].answer(listing('src/a.ts'));
    await t.settle();
    expect(t.rows()).toEqual(['src/a.ts updating…']);
    t.chat.session = { ...SESSION, cwd: '/workspace/docs-site' };
    flushSync();
    expect(t.feed.changes).toBeNull();
    expect(t.feed.sessionRows[0].openPath).toBe('/workspace/docs-site/src/a.ts');
    expect(t.reads.map((read) => read.cwd)).toEqual(['/workspace/demo-app', '/workspace/docs-site']);
  });
});

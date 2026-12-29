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
import { listedRun, overlayRunOnSession } from './sessionStatus';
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
      session: overlayRunOnSession(chat.session, chat.run ? listedRun(chat.run) : null),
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

describe('while git is being read', () => {
  /** Ten edits that all end while the first reading of the open tab still runs. */
  async function burst() {
    const t = open();
    for (let i = 0; i < 10; i += 1) {
      t.startEdit(`src/f${i}.ts`);
      t.endEdit(`src/f${i}.ts`);
    }
    await t.settle();
    return t;
  }

  it('reads once more for ten edits, after the last of them, and shows each edit at once', async () => {
    const t = await burst();
    expect(t.reads).toHaveLength(1);
    expect(t.rows()).toHaveLength(10);

    t.reads[0].answer(listing('src/f0.ts'));
    await t.settle();
    expect(t.reads).toHaveLength(2);
    expect(t.feed.loading).toBe(true);
    // The answer of the first reading is shown meanwhile.
    expect(t.rows().slice(0, 2)).toEqual(['src/f0.ts git', 'src/f1.ts no current change']);

    t.reads[1].answer(listing(...Array.from({ length: 10 }, (_, i) => `src/f${i}.ts`)));
    await t.settle();
    expect(t.rows()).toEqual(Array.from({ length: 10 }, (_, i) => `src/f${i}.ts git`));
    expect(t.feed.loading).toBe(false);
    expect(t.reads).toHaveLength(2);
  });

  it('reads again at the end of the turn, also after a reading that failed', async () => {
    const t = open();
    t.startEdit('src/a.ts');
    t.event({ event: 'run.completed', output: 'Done' });
    t.reads[0].fail();
    await t.settle();
    expect(t.reads).toHaveLength(2);
    t.reads[1].answer(listing('src/a.ts'));
    await t.settle();
    expect(t.feed.changes?.status).toBe('ok');
    expect(t.reads).toHaveLength(2);
  });

  it('keeps the second reading until the tab is shown again', async () => {
    const t = await burst();
    t.chat.active = false;
    flushSync();
    t.reads[0].answer(listing());
    await t.settle();
    expect(t.reads).toHaveLength(1);
    t.chat.active = true;
    flushSync();
    expect(t.reads).toHaveLength(2);
  });

  it('asks for another chat at once and never shows the files of the one before', async () => {
    const t = await burst();
    t.chat.run = null;
    t.chat.session = { ...SESSION, id: 'session-2', cwd: '/workspace/docs-site' };
    flushSync();
    expect(t.reads.map((read) => read.cwd)).toEqual(['/workspace/demo-app', '/workspace/docs-site']);

    t.reads[0].answer(listing('src/f0.ts'));
    await t.settle();
    expect(t.feed.changes).toBeNull();
    expect(t.feed.loading).toBe(true);
    t.reads[1].answer({ ...listing('intro.md'), root: '/workspace/docs-site' });
    await t.settle();
    expect(t.feed.changes?.root).toBe('/workspace/docs-site');
    expect(t.reads).toHaveLength(2);
  });

  it('still reads at once on Refresh, and only the later answer counts', async () => {
    const t = await burst();
    void t.feed.refresh();
    expect(t.reads).toHaveLength(2);
    t.reads[1].answer(listing('src/f1.ts'));
    await t.settle();
    t.reads[0].answer(listing('src/f0.ts'));
    await t.settle();
    expect(t.feed.changes?.files.map((file) => file.path)).toEqual(['src/f1.ts']);
    expect(t.reads).toHaveLength(2);
  });

  it('reads nothing more once the tab is closed', async () => {
    const t = await burst();
    stop();
    t.reads[0].answer(listing());
    await t.settle();
    expect(t.reads).toHaveLength(1);
  });
});

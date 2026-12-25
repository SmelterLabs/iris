import { describe, expect, it } from 'vitest';
import {
  BACKFILL_MAX_PER_WINDOW,
  BACKFILL_MIN_GAP_MS,
  BACKFILL_WINDOW_MS,
  MAX_ANSWER_INPUT_CHARS,
  MAX_FALLBACK_CHARS,
  MAX_FALLBACK_INPUT_CHARS,
  MAX_TITLE_CHARS,
  NAMING_PLACEHOLDER,
  buildFirstTurnMessages,
  buildHistoryMessages,
  canRequestTitle,
  chooseTitleMechanism,
  cleanGeneratedTitle,
  createTitleBackfillQueue,
  describeSessionTitle,
  fallbackTitle,
  isBackfillCandidate,
  isChosenNamingModel,
  isTitleConflictError,
  mergeLiveSummary,
  messagesFromResponse,
  newTitleRecord,
  parseTitleRecords,
  pickNamingModel,
  pruneTitleRecords,
  resolveNamingModel,
  titleRecordsToPersist,
  titleVariants,
  visibleTitle,
} from './sessionTitles';
import { UNTITLED_SESSION_TITLE } from './pendingSessions';
import type {
  ModelOptionsResponse,
  ModelProviderOption,
  SessionSummary,
  TitleCapabilities,
  TitleRecord,
} from './types';

function session(over: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: UNTITLED_SESSION_TITLE,
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_000,
    messageCount: 0,
    source: 'api_server',
    titleOrigin: 'none',
    titleSource: null,
    ...over,
  };
}

function record(title: string): TitleRecord {
  return { phase: 'settled', title };
}

function provider(slug: string, models: string[], over: Partial<ModelProviderOption> = {}): ModelProviderOption {
  return {
    slug,
    name: slug,
    isCurrent: false,
    isUserDefined: false,
    authenticated: true,
    models,
    featuredModels: [],
    ...over,
  };
}

const CAPS: TitleCapabilities = {
  bridgeAvailable: true,
  available: true,
  nativeEnabled: true,
  nativeModel: true,
};

describe('cleanGeneratedTitle', () => {
  it('keeps a good title as it is', () => {
    expect(cleanGeneratedTitle('Upgrade the app server to the latest release')).toEqual({
      title: 'Upgrade the app server to the latest release',
      reason: null,
    });
  });

  it('strips quotes, labels, markdown, trailing punctuation and newlines', () => {
    const cases: Array<[string, string]> = [
      ['"Fix the login redirect loop"', 'Fix the login redirect loop'],
      ['“Fix the login redirect loop.”', 'Fix the login redirect loop'],
      ['Title: Fix the login redirect loop', 'Fix the login redirect loop'],
      ['Session title - Fix the login redirect loop!', 'Fix the login redirect loop'],
      ['**Fix the login redirect loop**', 'Fix the login redirect loop'],
      ['# Fix the login redirect loop', 'Fix the login redirect loop'],
      ['\n\n  Fix the login redirect loop  \nIt names the task.', 'Fix the login redirect loop'],
      ['fix the login redirect loop', 'Fix the login redirect loop'],
      ['Fix the login\tredirect   loop…', 'Fix the login redirect loop'],
      ['```\nFix the login redirect loop\n```', 'Fix the login redirect loop'],
      ['{"title": "Fix the login redirect loop"}', 'Fix the login redirect loop'],
      ['<think>The user wants a fix.</think>\nFix the login redirect loop', 'Fix the login redirect loop'],
    ];
    for (const [raw, title] of cases) {
      expect(cleanGeneratedTitle(raw), raw).toEqual({ title, reason: null });
    }
  });

  it('removes emoji and control characters', () => {
    expect(cleanGeneratedTitle('🚀 Deploy the staging build ✅').title).toBe('Deploy the staging build');
    expect(cleanGeneratedTitle('Deploy\u0000 the​ staging build').title).toBe('Deploy the staging build');
  });

  it('keeps titles in other languages and scripts', () => {
    expect(cleanGeneratedTitle('Mettre à jour le serveur d’application').title).toBe(
      'Mettre à jour le serveur d’application',
    );
    expect(cleanGeneratedTitle('アプリサーバーを最新版に更新').title).toBe('アプリサーバーを最新版に更新');
    expect(cleanGeneratedTitle('「アプリサーバーの更新」').title).toBe('アプリサーバーの更新');
  });

  it('rejects an empty or meaningless answer', () => {
    for (const raw of ['', '   ', '""', '...', '---', null, undefined, 42, {}]) {
      expect(cleanGeneratedTitle(raw), String(raw)).toEqual({ title: null, reason: 'empty' });
    }
  });

  it('rejects a refusal or a non-answer', () => {
    for (const raw of [
      "I'm sorry, but I can't help with that.",
      'I cannot generate a title',
      'Sorry, I need more context',
      'As an AI, I am unable to',
      'Untitled',
      'Untitled session',
      'N/A',
      'None',
    ]) {
      expect(cleanGeneratedTitle(raw), raw).toEqual({ title: null, reason: 'refusal' });
    }
  });

  it('rejects an answer that is a sentence or a paragraph, not a title', () => {
    const answer =
      'To upgrade the app server you should first check the release notes and then run the installer on each host';
    expect(cleanGeneratedTitle(answer)).toEqual({ title: null, reason: 'too_long' });
    expect(cleanGeneratedTitle('one two three four five six seven eight nine ten eleven twelve thirteen').reason).toBe(
      'too_long',
    );
  });

  it('caps the length at a word boundary', () => {
    const long = 'Investigate intermittent Postgres connection pool exhaustion under sustained load';
    const { title } = cleanGeneratedTitle(long);
    expect(title).not.toBeNull();
    expect((title as string).length).toBeLessThanOrEqual(MAX_TITLE_CHARS);
    expect(long.startsWith(title as string)).toBe(true);
    expect(long[(title as string).length]).toBe(' ');
  });

  it('keeps long identifiers that are not secrets', () => {
    for (const raw of [
      'Fix POSTGRES_CONNECTION_POOL_EXHAUSTION error',
      'Review feature-session-naming-from-first-message branch',
      'Refactor AbstractSingletonProxyFactoryBeanGenerator',
    ]) {
      expect(cleanGeneratedTitle(raw), raw).toEqual({ title: raw, reason: null });
    }
  });

  it('treats reasoning that was cut off before it closed as no title', () => {
    expect(cleanGeneratedTitle('<think>The user wants a fix for the login')).toEqual({
      title: null,
      reason: 'empty',
    });
    expect(cleanGeneratedTitle('<thinking>\nLet me see.\nFix the login').reason).toBe('empty');
    expect(cleanGeneratedTitle('<think>a</think>\n<think>cut off').reason).toBe('empty');
  });

  it('never returns a secret, an email address, a long path or a full URL', () => {
    expect(cleanGeneratedTitle('Rotate key sk-abcdefghijklmnop1234').reason).toBe('secret');
    expect(cleanGeneratedTitle('Use Bearer abcdefghijkl for the API').reason).toBe('secret');
    expect(cleanGeneratedTitle('Email person@example.com the report').reason).toBe('secret');
    expect(cleanGeneratedTitle('Debug 0123456789abcdef0123456789abcdef token').reason).toBe('secret');
    expect(cleanGeneratedTitle('Check aB3dEfGh1jKlMn0pQrStUvWx-Yz_12345678 value').reason).toBe('secret');
    expect(cleanGeneratedTitle('Check q7wertyuiopasdfghjklzxcvbnmqwertyuiop value').reason).toBe('secret');
    expect(cleanGeneratedTitle('Fix /workspace/demo-app/src/routes/login.ts redirect').title).toBe(
      'Fix login.ts redirect',
    );
    expect(cleanGeneratedTitle('Summarize https://example.com/docs/guide/page?x=1 for me').title).toBe(
      'Summarize example.com for me',
    );
  });
});

describe('fallbackTitle', () => {
  it('uses the cleaned first line of the prompt', () => {
    expect(fallbackTitle('  fix the login page.\nIt redirects forever.')).toBe('Fix the login page');
    expect(fallbackTitle('"What is a mutex?"')).toBe('What is a mutex?');
  });

  it('cuts a long line at a word boundary and marks the cut', () => {
    const title = fallbackTitle(
      'Please upgrade the application server on the staging host to the latest stable release',
    ) as string;
    expect(title.endsWith('…')).toBe(true);
    expect(title.length).toBeLessThanOrEqual(MAX_FALLBACK_CHARS + 1);
    expect(title).toBe('Please upgrade the application server on the…');
  });

  it('shortens paths and drops secrets', () => {
    expect(fallbackTitle('open /workspace/demo-app/src/main.ts')).toBe('Open main.ts');
    expect(fallbackTitle('use sk-abcdefghijklmnop1234 to call it')).toBe('Use to call it');
  });

  it('falls back to an attachment name, then to nothing', () => {
    expect(fallbackTitle('', ['/workspace/demo-app/report.pdf'])).toBe('report.pdf');
    expect(fallbackTitle('```\ncode only\n```', ['notes.txt'])).toBe('notes.txt');
    expect(fallbackTitle('   ')).toBeNull();
    expect(fallbackTitle(null)).toBeNull();
  });

  // Each repeats what one of the path, URL, secret and email patterns scans again and again.
  const SLOW_UNITS = ['a', 'a.', 'a-', 'a+', 'a@', '/', '/a', 'a/'];

  it('names a very long line without stalling', () => {
    for (const unit of SLOW_UNITS) {
      const text = unit.repeat(400_000 / unit.length);
      const started = performance.now();
      const shown = visibleTitle(session({ preview: text, titleOrigin: 'preview' }));
      const typed = fallbackTitle(text);
      expect(performance.now() - started, unit).toBeLessThan(500);
      for (const title of [shown, typed]) {
        expect(title?.length ?? 0, unit).toBeLessThanOrEqual(MAX_FALLBACK_CHARS + 1);
      }
    }
  });

  it('stays quick for a whole list of long previews', () => {
    const rows = SLOW_UNITS.flatMap((unit) =>
      Array.from({ length: 125 }, () => session({ preview: unit.repeat(1000), titleOrigin: 'preview' })),
    );
    const started = performance.now();
    for (const row of rows) visibleTitle(row);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it('still reads past a long code block and drops a secret next to the input limit', () => {
    expect(fallbackTitle(`\`\`\`\n${'code '.repeat(1000)}\n\`\`\`\nexplain this`)).toBe('Explain this');
    // Cut inside the key, the rest of it would no longer be recognized as one.
    const url = `https://example.com/${'a'.repeat(MAX_FALLBACK_INPUT_CHARS - 40)}`;
    expect(fallbackTitle(`${url} use 0123456789abcdef0123456789abcdef`)).toBe('Example.com use');
  });

  it('refuses a generated title of any length without stalling', () => {
    for (const unit of [...SLOW_UNITS, '<think>', '{"title":"']) {
      const started = performance.now();
      expect(cleanGeneratedTitle(unit.repeat(400_000 / unit.length)).title, unit).toBeNull();
      cleanGeneratedTitle(unit.repeat(MAX_ANSWER_INPUT_CHARS / unit.length));
      expect(performance.now() - started, unit).toBeLessThan(500);
    }
  });
});

describe('describeSessionTitle', () => {
  it('shows the placeholder while a name is written, never the untitled label', () => {
    const shown = describeSessionTitle(session({ messageCount: 1 }), newTitleRecord({
      kind: 'first', prompt: 'hi', nowMs: 1,
    }));
    expect(shown).toEqual({ title: NAMING_PLACEHOLDER, pending: true, provisional: false, wanted: false });
  });

  it('keeps the stand-in after a failure without requesting another title', () => {
    const shown = describeSessionTitle(
      session({ messageCount: 1 }),
      record('Fix the login page'),
    );
    expect(shown).toEqual({ title: 'Fix the login page', pending: false, provisional: false, wanted: false });
  });

  it('shows the gateway title once there is one', () => {
    const named = session({ title: 'Login redirect loop', titleOrigin: 'gateway', titleSource: 'llm', messageCount: 4 });
    expect(describeSessionTitle(named, undefined)).toEqual({
      title: 'Login redirect loop',
      pending: false,
      provisional: false,
      wanted: false,
    });
    // A late model name cannot displace the first message already shown.
    expect(describeSessionTitle(named, record('Fix the…')).title).toBe(
      'Fix the…',
    );
  });

  it('never shows the untitled label on a session that holds a message', () => {
    const withCount = describeSessionTitle(session({ messageCount: 3, preview: 'fix the login page' }), undefined);
    expect(withCount).toEqual({ title: 'Fix the login page', pending: false, provisional: false, wanted: false });
    const running = describeSessionTitle(session(), undefined, { hasLiveRun: true });
    expect(running.title).not.toBe(UNTITLED_SESSION_TITLE);
    expect(running.wanted).toBe(true);
    const noPreview = describeSessionTitle(session({ messageCount: 2, createdAt: 0 }), undefined);
    expect(noPreview.title).toBe('Earlier session');
  });

  it('leaves an empty session and a not-yet-created one alone', () => {
    expect(describeSessionTitle(session(), undefined)).toEqual({
      title: UNTITLED_SESSION_TITLE,
      pending: false,
      provisional: false,
      wanted: false,
    });
    const local = session({ localOnly: true, title: 'New session' });
    expect(describeSessionTitle(local, record('Draft')).title).toBe('New session');
  });
});

describe('chooseTitleMechanism', () => {
  it('is off when auto-naming is off', () => {
    expect(chooseTitleMechanism({ autoName: false, capabilities: CAPS, namingModel: null })).toBe('off');
  });

  it('only watches a gateway that has no title route or could not be asked', () => {
    expect(chooseTitleMechanism({ autoName: true, capabilities: null, namingModel: null })).toBe('watch');
    expect(
      chooseTitleMechanism({
        autoName: true,
        capabilities: { ...CAPS, bridgeAvailable: false, available: false },
        namingModel: null,
      }),
    ).toBe('watch');
  });

  it('prefers the gateway own naming when it uses a model', () => {
    expect(chooseTitleMechanism({ autoName: true, capabilities: CAPS, namingModel: null })).toBe('native');
  });

  it('asks the title route when the gateway does not name with a model or a model was chosen', () => {
    expect(
      chooseTitleMechanism({ autoName: true, capabilities: { ...CAPS, nativeEnabled: false }, namingModel: null }),
    ).toBe('bridge');
    expect(
      chooseTitleMechanism({ autoName: true, capabilities: { ...CAPS, nativeModel: false }, namingModel: null }),
    ).toBe('bridge');
    expect(
      chooseTitleMechanism({
        autoName: true,
        capabilities: CAPS,
        namingModel: { provider: 'provider-alpha', model: 'alpha-mini' },
      }),
    ).toBe('bridge');
  });

  it('knows when a title can be requested at all', () => {
    expect(canRequestTitle(CAPS)).toBe(true);
    expect(canRequestTitle({ ...CAPS, available: false })).toBe(false);
    expect(canRequestTitle(null)).toBe(false);
  });
});

describe('first messages', () => {
  it('sends only the prompt, even for a greeting', () => {
    expect(buildFirstTurnMessages('hi')).toEqual([{ role: 'user', text: 'hi' }]);
    expect(buildFirstTurnMessages('   ')).toEqual([]);
    expect(buildFirstTurnMessages('x'.repeat(5000))[0].text.length).toBe(1200);
  });
});

describe('records', () => {
  it('saves the visible text or first-message fallback, without an automatic retry', () => {
    const stored = titleRecordsToPersist({
      'agent-alpha:sess-1': newTitleRecord({ kind: 'first', prompt: 'fix the login page', nowMs: 1 }),
      'agent-alpha:sess-2': record('Deploy notes'),
      'agent-alpha:sess-3': newTitleRecord({ kind: 'first', prompt: '  ', nowMs: 1 }),
    });
    expect(stored).toEqual({
      'agent-alpha:sess-1': record('Fix the login page'),
      'agent-alpha:sess-2': record('Deploy notes'),
    });
    expect(parseTitleRecords(stored)).toEqual(stored);
  });

  it('reads legacy titles without restoring a second naming attempt', () => {
    const parsed = parseTitleRecords({
      'agent-alpha:sess-1': { kind: 'first', phase: 'provisional', title: ' Fix the login page ', retryWhenOnline: true },
      'agent-alpha:sess-2': { phase: 'provisional' },
      'agent-alpha:sess-3': { phase: 'named', written: 'Hello', thin: true },
      'agent-alpha:sess-4': 'nope',
      nokey: { phase: 'provisional', title: 'x' },
    });
    expect(parsed).toEqual({
      'agent-alpha:sess-1': record('Fix the login page'),
      'agent-alpha:sess-3': record('Hello'),
    });
    expect(parseTitleRecords(null)).toEqual({});
    expect(parseTitleRecords([])).toEqual({});
  });

  it('forgets records of sessions and agents that are gone', () => {
    const records = {
      'agent-alpha:sess-1': record('A'),
      'agent-alpha:sess-gone': record('B'),
      'agent-beta:sess-2': record('C'),
      'agent-removed:sess-3': record('D'),
    };
    const pruned = pruneTitleRecords(records, {
      agentIds: new Set(['agent-alpha', 'agent-beta']),
      // agent-beta could not be listed completely, so nothing of it is judged.
      completeAgentIds: new Set(['agent-alpha']),
      liveKeys: new Set(['agent-alpha:sess-1']),
    });
    expect(Object.keys(pruned)).toEqual(['agent-alpha:sess-1', 'agent-beta:sess-2']);
    const same = pruneTitleRecords(pruned, {
      agentIds: new Set(['agent-alpha', 'agent-beta']),
      completeAgentIds: new Set(['agent-alpha']),
      liveKeys: new Set(['agent-alpha:sess-1']),
    });
    expect(same).toBe(pruned);
  });
});

describe('naming model', () => {
  const options: ModelOptionsResponse = {
    model: 'alpha-large',
    provider: 'provider-alpha',
    providers: [
      provider('provider-beta', ['beta-nano', 'beta-pro']),
      provider('provider-alpha', ['alpha-large', 'alpha-mini', 'alpha-embed-small'], { isCurrent: true }),
      provider('provider-gamma', ['gamma-haiku'], { authenticated: false }),
    ],
  };

  it('picks a small model of the provider in use', () => {
    expect(pickNamingModel(options)).toEqual({ provider: 'provider-alpha', model: 'alpha-mini' });
  });

  it('looks at other signed-in providers when the current one has no small model', () => {
    const picked = pickNamingModel({
      ...options,
      providers: [
        provider('provider-alpha', ['alpha-large'], { isCurrent: true }),
        provider('provider-gamma', ['gamma-haiku'], { authenticated: false }),
        provider('provider-beta', ['beta-pro', 'beta-nano']),
      ],
    });
    expect(picked).toEqual({ provider: 'provider-beta', model: 'beta-nano' });
  });

  it('returns nothing when no small model is offered', () => {
    expect(pickNamingModel({ ...options, providers: [provider('provider-alpha', ['alpha-large'])] })).toBeNull();
    expect(pickNamingModel(null)).toBeNull();
  });

  it('keeps the chosen model while the gateway offers it', () => {
    const chosen = { provider: 'provider-beta', model: 'beta-pro' };
    expect(resolveNamingModel(chosen, options)).toEqual(chosen);
    expect(resolveNamingModel(chosen, null)).toEqual(chosen);
    expect(resolveNamingModel({ provider: 'provider-beta', model: 'beta-retired' }, options)).toEqual({
      provider: 'provider-alpha',
      model: 'alpha-mini',
    });
    expect(resolveNamingModel(null, options)).toEqual({ provider: 'provider-alpha', model: 'alpha-mini' });
  });
});

describe('history excerpt', () => {
  it('keeps the opening and the latest messages, without tool rows', () => {
    const history = [
      { id: 1, role: 'user', content: 'Why does the deploy fail?' },
      { id: 2, role: 'assistant', content: 'Let me look.' },
      { id: 3, role: 'tool', content: '{"ok":true}' },
      { id: 4, role: 'assistant', content: 'The migration step times out.' },
      { id: 5, role: 'user', content: 'Raise the timeout.' },
      { id: 6, role: 'assistant', content: 'Done.' },
      { id: 7, role: 'user', content: 'Now add a retry.' },
      { id: 8, role: 'assistant', content: 'Added.' },
      { id: 9, role: 'user', content: 'Thanks.' },
    ];
    const messages = buildHistoryMessages(history, 'Why does the deploy fail?');
    expect(messages.length).toBe(6);
    expect(messages[0]).toEqual({ role: 'user', text: 'Why does the deploy fail?' });
    expect(messages[messages.length - 1]).toEqual({ role: 'user', text: 'Thanks.' });
    expect(messages.some((m) => m.text.includes('"ok"'))).toBe(false);
  });

  it('adds the opening when it lies outside the loaded window', () => {
    const messages = buildHistoryMessages([{ id: 40, role: 'assistant', content: 'Added.' }], 'Why does the deploy fail?');
    expect(messages).toEqual([
      { role: 'user', text: 'Why does the deploy fail?' },
      { role: 'assistant', text: 'Added.' },
    ]);
  });

  it('holds no user message for a session without one', () => {
    expect(buildHistoryMessages([], '').some((m) => m.role === 'user')).toBe(false);
    expect(buildHistoryMessages([{ id: 1, role: 'tool', content: 'x' }], null)).toEqual([]);
  });

  it('orders the rows of a messages response oldest first', () => {
    const rows = messagesFromResponse({
      data: [
        { id: 3, role: 'assistant', content: 'b' },
        { id: 2, role: 'user', content: 'a' },
      ],
    });
    expect(rows.map((r) => r.id)).toEqual([2, 3]);
    expect(messagesFromResponse(null)).toEqual([]);
    expect(messagesFromResponse({ data: 'nope' })).toEqual([]);
  });
});

describe('mergeLiveSummary', () => {
  it('never lets the count or the last activity go backwards', () => {
    const before = session({ messageCount: 1, updatedAt: 200, pinned: true });
    const merged = mergeLiveSummary(before, session({ messageCount: 0, updatedAt: 150, title: 'Named', titleOrigin: 'gateway' }));
    expect(merged).toMatchObject({ messageCount: 1, updatedAt: 200, pinned: true, title: 'Named' });
    const later = mergeLiveSummary(before, session({ messageCount: 5, updatedAt: 260 }));
    expect(later).toMatchObject({ messageCount: 5, updatedAt: 260 });
    expect(mergeLiveSummary(undefined, before)).toBe(before);
  });
});

describe('isBackfillCandidate', () => {
  it('takes sessions that hold messages but no name', () => {
    expect(isBackfillCandidate(session({ messageCount: 3, titleOrigin: 'preview' }), undefined)).toBe(true);
    expect(isBackfillCandidate(session({ messageCount: 3 }), undefined)).toBe(true);
  });

  it('never takes an empty, named, archived, running or not-yet-created session', () => {
    expect(isBackfillCandidate(session(), undefined)).toBe(false);
    expect(isBackfillCandidate(session({ messageCount: 3, titleOrigin: 'gateway', title: 'Named' }), undefined)).toBe(false);
    expect(isBackfillCandidate(session({ messageCount: 3, archived: true }), undefined)).toBe(false);
    expect(isBackfillCandidate(session({ messageCount: 3, status: 'running' }), undefined)).toBe(false);
    expect(isBackfillCandidate(session({ messageCount: 3, localOnly: true }), undefined)).toBe(false);
  });

  it('leaves visible first messages, settled records and requests in flight alone', () => {
    const row = session({ messageCount: 3 });
    expect(isBackfillCandidate(row, newTitleRecord({ kind: 'first', prompt: 'hi', nowMs: 1 }))).toBe(false);
    expect(isBackfillCandidate(row, record('A'))).toBe(false);
    expect(isBackfillCandidate({ ...row, preview: 'check the migration', titleOrigin: 'preview' }, null)).toBe(false);
  });
});

describe('createTitleBackfillQueue', () => {
  /** A hand-driven clock: timers fire only when the test advances it. */
  function harness(options: { minGapMs?: number; maxPerWindow?: number; windowMs?: number } = {}) {
    let now = 0;
    let nextId = 1;
    const timers = new Map<number, { at: number; fn: () => void }>();
    const started: Array<{ key: string; at: number }> = [];
    const finishers: Array<() => void> = [];
    const queue = createTitleBackfillQueue({
      ...options,
      now: () => now,
      setTimer: (fn, ms) => {
        const id = nextId++;
        timers.set(id, { at: now + ms, fn });
        return id;
      },
      clearTimer: (handle) => void timers.delete(handle as number),
      run: (key) =>
        new Promise<void>((resolve) => {
          started.push({ key, at: now });
          finishers.push(resolve);
        }),
    });
    async function settle() {
      for (let i = 0; i < 5; i += 1) await Promise.resolve();
    }
    async function advance(ms: number) {
      const end = now + ms;
      for (;;) {
        const due = [...timers.entries()].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        await settle();
      }
      now = end;
    }
    async function finishOne() {
      finishers.shift()?.();
      await settle();
    }
    return { queue, started, advance, finishOne, timers };
  }

  it('starts nothing until a session is offered', () => {
    const h = harness();
    expect(h.started).toEqual([]);
    expect(h.queue.pending()).toBe(0);
  });

  it('runs one request at a time, with a pause between two starts', async () => {
    const h = harness();
    for (const key of ['a', 'b', 'c']) h.queue.offer(key);
    expect(h.started.map((s) => s.key)).toEqual(['a']);
    // Still running: nothing else starts however long it takes.
    await h.advance(60_000);
    expect(h.started.length).toBe(1);
    await h.finishOne();
    expect(h.started.map((s) => s.key)).toEqual(['a', 'b']);
    // Finished at once: the next one still waits for the gap.
    await h.finishOne();
    expect(h.started.length).toBe(2);
    await h.advance(BACKFILL_MIN_GAP_MS - 1);
    expect(h.started.length).toBe(2);
    await h.advance(1);
    expect(h.started.map((s) => s.key)).toEqual(['a', 'b', 'c']);
    expect(h.started[2].at - h.started[1].at).toBe(BACKFILL_MIN_GAP_MS);
  });

  it('caps how many start within a window, so a long list is never a burst', async () => {
    const h = harness();
    const total = BACKFILL_MAX_PER_WINDOW + 5;
    for (let i = 0; i < total; i += 1) h.queue.offer(`s${i}`);
    // Every request answers at once; only the limits hold the queue back.
    for (let i = 0; i < 200 && h.started.length < BACKFILL_MAX_PER_WINDOW; i += 1) {
      await h.finishOne();
      await h.advance(BACKFILL_MIN_GAP_MS);
    }
    expect(h.started.length).toBe(BACKFILL_MAX_PER_WINDOW);
    await h.finishOne();
    await h.advance(BACKFILL_MIN_GAP_MS * 3);
    expect(h.started.length).toBe(BACKFILL_MAX_PER_WINDOW);
    // Once the window has moved on, the rest follows at the same pace.
    await h.advance(BACKFILL_WINDOW_MS);
    expect(h.started.length).toBeGreaterThan(BACKFILL_MAX_PER_WINDOW);
    for (let i = 1; i < h.started.length; i += 1) {
      expect(h.started[i].at - h.started[i - 1].at).toBeGreaterThanOrEqual(BACKFILL_MIN_GAP_MS);
    }
    for (let i = BACKFILL_MAX_PER_WINDOW; i < h.started.length; i += 1) {
      expect(h.started[i].at - h.started[i - BACKFILL_MAX_PER_WINDOW].at).toBeGreaterThanOrEqual(BACKFILL_WINDOW_MS);
    }
  });

  it('takes a session once, until it is released', async () => {
    const h = harness({ minGapMs: 10 });
    expect(h.queue.offer('a')).toBe(true);
    expect(h.queue.offer('a')).toBe(false);
    await h.finishOne();
    expect(h.queue.offer('a')).toBe(false);
    h.queue.release('a');
    expect(h.queue.offer('a')).toBe(true);
    await h.advance(10);
    expect(h.started.map((s) => s.key)).toEqual(['a', 'a']);
  });

  it('survives a failing request and stops when disposed', async () => {
    let calls = 0;
    const queue = createTitleBackfillQueue({
      minGapMs: 0,
      run: async () => {
        calls += 1;
        throw new Error('gateway restarting');
      },
    });
    queue.offer('a');
    queue.offer('b');
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
    expect(calls).toBe(2);
    queue.dispose();
    expect(queue.offer('c')).toBe(false);
    expect(queue.pending()).toBe(0);
  });
});

describe('storing a title', () => {
  it('recognizes a title the gateway refuses as already in use', () => {
    expect(isTitleConflictError(new Error('HTTP 400: {"error":{"code":"invalid_title","message":"Title already in use"}}'))).toBe(true);
    expect(isTitleConflictError(new Error('HTTP 500: boom'))).toBe(false);
    expect(isTitleConflictError(new Error('connection refused'))).toBe(false);
  });

  it('offers numbered variants', () => {
    expect(titleVariants('Fix the build')).toEqual([
      'Fix the build',
      'Fix the build (2)',
      'Fix the build (3)',
      'Fix the build (4)',
    ]);
  });
});

describe('isChosenNamingModel', () => {
  it('tells the model chosen in Settings from an automatic pick', () => {
    const chosen = { provider: 'provider-alpha', model: 'alpha-mini' };
    expect(isChosenNamingModel(chosen, { provider: 'provider-alpha', model: 'alpha-mini' })).toBe(true);
    expect(isChosenNamingModel(chosen, { provider: 'provider-beta', model: 'beta-nano' })).toBe(false);
    expect(isChosenNamingModel(null, { provider: 'provider-alpha', model: 'alpha-mini' })).toBe(false);
    expect(isChosenNamingModel(chosen, null)).toBe(false);
  });
});

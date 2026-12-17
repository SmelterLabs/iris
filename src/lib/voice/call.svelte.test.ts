// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInitialRunState } from '../runs';
import type { ActiveRunState, PersistedMessage } from '../types';
import type { VoiceLiveHandlers } from './types';

/** The scripted stand-in for the vendor session: what the call told it, and its handlers. */
const fake = vi.hoisted(() => ({
  handlers: null as null | VoiceLiveHandlers,
  spoken: [] as string[],
  notes: [] as string[],
  closed: 0,
  /** The socket sessions built, as `engine:agentId`. */
  socketSessions: [] as string[],
  startError: null as null | Error,
  window: [] as { speaker: 'assistant' | 'user'; text: string; startMs: number; endMs: number }[],
}));

vi.mock('./gptLive', () => ({
  VoiceLiveSession: class {
    activeDelegationId: null | string = null;
    sessionId: null | string = null;
    connected = true;
    constructor(handlers: VoiceLiveHandlers) {
      fake.handlers = handlers;
    }
    async start() {
      if (fake.startError) throw fake.startError;
    }
    think(_id: null | string, content: string) {
      fake.notes.push(content);
    }
    speak(_id: null | string, content: string) {
      fake.spoken.push(content);
    }
    progress() {}
    wrapUp(_id: null | string, _full: string, remaining: number) {
      fake.spoken.push(`wrap-up:${remaining}`);
    }
    instruct() {}
    setMuted() {}
    dropQueuedSpeech() {}
    close() {
      fake.closed += 1;
      fake.handlers?.onClosed('close_requested', null);
    }
    contextWindow() {
      return fake.window;
    }
  },
}));

vi.mock('./realtimeSocket', async () => {
  const { VoiceLiveSession } = await import('./gptLive');
  return {
    RealtimeSocketLiveSession: class extends VoiceLiveSession {
      constructor(engine: string, handlers: VoiceLiveHandlers, agentId: string) {
        super(handlers, agentId);
        fake.socketSessions.push(`${engine}:${agentId}`);
      }
    },
  };
});

import { historyFromMessages, runProgress, runResponse, VoiceCall, type VoiceCallHost } from './call.svelte';

function run(id: string, patch: Partial<ActiveRunState> = {}): ActiveRunState {
  return {
    ...createInitialRunState({
      runId: id,
      agentId: 'agent-alpha',
      sessionId: 'session-1',
      userText: 'request',
      attachments: [],
      nowMs: 1_000,
    }),
    status: 'running',
    ...patch,
  };
}

const text = (id: string, value: string) => ({ kind: 'text' as const, id, text: value, at: 2_000 });
const steer = (id: string, value: string) => ({ kind: 'steer' as const, id, text: value, at: 2_500 });

describe('runResponse', () => {
  it('reads the text of a turn in order and marks what follows a steer', () => {
    const response = runResponse(
      run('r1', { parts: [text('t0', 'First answer.'), steer('s1', 'use Rome'), text('t2', 'Rome answer.')] }),
      null,
    );
    expect(response?.text).toBe('First answer.\n\nRome answer.');
    expect(response?.corrections).toBe(1);
    expect(response?.bubbles.map((bubble) => bubble.correction)).toEqual([0, 1]);
    expect(response?.pending).toBe(true);
  });

  it('is null for a turn without text and for the turn already voiced', () => {
    expect(runResponse(run('r1'), null)).toBeNull();
    expect(runResponse(run('r1', { parts: [text('t0', 'Done.')] }), 'r1')).toBeNull();
    expect(runResponse(null, null)).toBeNull();
  });

  it('is no longer pending once the turn has ended', () => {
    expect(runResponse(run('r1', { status: 'completed', parts: [text('t0', 'Done.')] }), null)?.pending).toBe(false);
  });
});

describe('runProgress', () => {
  it('names the running tool and counts the steps taken', () => {
    const progress = runProgress(
      run('r1', {
        interim: ['Looking at the files.'],
        toolCalls: [
          { id: 'a', tool: 'read_file', preview: '', status: 'completed', startedAt: 1 },
          { id: 'b', tool: 'terminal', preview: '', status: 'running', startedAt: 2 },
        ],
      }),
    );
    expect(progress).toEqual({ stepsDone: 1, tool: { name: 'terminal' }, commentary: 'Looking at the files.' });
  });
});

describe('historyFromMessages', () => {
  it('keeps the text of user and assistant messages only', () => {
    const messages: PersistedMessage[] = [
      { role: 'user', content: 'Plan the trip.' },
      { role: 'tool', content: '{"ok":true}' },
      { role: 'assistant', content: 'Here is the plan.' },
    ];
    expect(historyFromMessages(messages).map((message) => [message.role, message.content[0].text])).toEqual([
      ['user', 'Plan the trip.'],
      ['assistant', 'Here is the plan.'],
    ]);
  });
});

describe('VoiceCall', () => {
  let host: VoiceCallHost & { submitted: { text: string; context: string }[]; stopped: number; steered: string[] };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    Object.assign(fake, { handlers: null, spoken: [], notes: [], closed: 0, socketSessions: [], startError: null, window: [] });
    host = {
      agentId: 'agent-alpha',
      submitted: [],
      stopped: 0,
      steered: [],
      seedHistory: async () => [],
      submit: async (value, context) => {
        host.submitted.push({ text: value, context });
      },
      steer: async (value) => {
        host.steered.push(value);
      },
      stop: async () => {
        host.stopped += 1;
      },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** The user says `words`, and the voice hands the request off as delegation `id`. */
  async function handOff(id: string, words: string) {
    const at = Date.now();
    fake.window = [...fake.window, { speaker: 'user', text: words, startMs: at, endMs: at + 100 }];
    await fake.handlers!.onDelegation(id, fake.window, { utterance: fake.window.length });
    await vi.advanceTimersByTimeAsync(0);
  }

  it('listens once the session is up and is idle again after hanging up', async () => {
    const call = new VoiceCall(host);
    const started = call.start('gpt-live');
    expect(call.status).toBe('connecting');
    await started;
    expect(call.status).toBe('listening');
    call.end();
    expect(call.status).toBe('idle');
    expect(fake.closed).toBe(1);
  });

  it('runs the call on the engine it is started with', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    expect(call.engineName).toBe('GPT-Live');
    expect(fake.socketSessions).toEqual([]);
    call.end();

    await call.start('grok-live');
    expect(call.engineName).toBe('Grok Voice');
    expect(fake.socketSessions).toEqual(['grok-live:agent-alpha']);
    expect(call.status).toBe('listening');
    call.end();
  });

  it('says why a call could not start', async () => {
    fake.startError = new DOMException('denied', 'NotAllowedError');
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    expect(call.status).toBe('idle');
    expect(call.notice?.kind).toBe('error');
    expect(call.notice?.text).toContain('microphone');
  });

  it('sends a hand-off as a turn and speaks the reply once the turn has ended', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'What is the date today?');
    expect(host.submitted).toEqual([{ text: 'What is the date today?', context: 'User: What is the date today?' }]);
    expect(call.status).toBe('working');

    call.observeRun(run('r1', { parts: [text('t0', 'It is Thursday.')] }));
    await vi.advanceTimersByTimeAsync(3_000);
    // The last sentence of a turn still writing is not spoken: it may not be complete.
    expect(fake.spoken).toEqual([]);

    call.observeRun(run('r1', { status: 'completed', parts: [text('t0', 'It is Thursday. The 17th.')] }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.spoken).toEqual(['It is Thursday. The 17th.']);
    expect(call.status).toBe('listening');
  });

  it('does not send a hand-off that carries no words at all', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await fake.handlers!.onDelegation('d1', [], { utterance: 1 });
    await vi.advanceTimersByTimeAsync(0);
    expect(host.submitted).toEqual([]);
    expect(call.status).toBe('listening');
  });

  it('never voices the turn that was in the chat before the call', async () => {
    const call = new VoiceCall(host);
    const started = call.start('gpt-live');
    call.observeRun(run('r0', { status: 'completed', parts: [text('t0', 'An older answer.')] }));
    await started;
    await handOff('d1', 'Check the weather please.');
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.spoken).toEqual([]);
  });

  it('reads the reply out after the chat has stopped showing the finished turn live', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'What is the date today?');
    call.observeRun(run('r1'));
    await vi.advanceTimersByTimeAsync(1_000);
    call.observeRun(run('r1', { status: 'completed', parts: [text('t0', 'It is Thursday.')] }));
    // Stored in the chat's history, the turn leaves the live list before the next look at it.
    call.observeRun(null);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.spoken).toEqual(['It is Thursday.']);
    expect(call.status).toBe('listening');
  });

  it('waits for a request that is slow to be accepted, then reads its reply', async () => {
    let accept = () => {};
    host.submit = (value, context) => {
      host.submitted.push({ text: value, context });
      return new Promise<void>((resolve) => (accept = resolve));
    };
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'What is the date today?');
    // Creating a new chat for the first message can take longer than any fixed wait.
    await vi.advanceTimersByTimeAsync(40_000);
    expect(call.status).toBe('working');
    accept();
    call.observeRun(run('r1', { status: 'completed', parts: [text('t0', 'It is Thursday.')] }));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(fake.spoken).toEqual(['It is Thursday.']);
  });

  it('says so when the request could not be sent', async () => {
    host.submit = async () => {
      throw new Error('gateway offline');
    };
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'What is the date today?');
    expect(call.notice?.text).toContain('gateway offline');
    expect(fake.spoken).toEqual(['Sorry, I could not send that request.']);
    expect(call.status).toBe('listening');
  });

  it('counts a running turn that was dismissed as ended', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'Summarize the report.');
    call.observeRun(run('r1'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(call.status).toBe('working');
    call.observeRun(null);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(call.status).toBe('listening');
  });

  it('stops a running turn when a newer request replaces it', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'Compare Lisbon and Madrid.');
    call.observeRun(run('r1'));
    await vi.advanceTimersByTimeAsync(2_000);
    await handOff('d2', 'Forget that, compare Rome and Paris.');
    expect(host.stopped).toBe(1);
    expect(host.submitted.map((sent) => sent.text)).toEqual([
      'Compare Lisbon and Madrid.',
      'Forget that, compare Rome and Paris.',
    ]);
  });

  it('tells the user once that the chat waits for an approval, and never approves', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'Delete the old build folder.');
    call.observeRun(run('r1', {
      status: 'waiting_for_approval',
      pendingApproval: {
        runId: 'r1',
        requestId: 'ap-1',
        tool: 'terminal',
        command: 'rm -rf build',
        description: null,
        reason: null,
        choices: ['once', 'deny'],
      },
    }));
    await vi.advanceTimersByTimeAsync(6_000);
    expect(fake.spoken).toEqual(['Hermes needs your approval before it can go on. The request is in the chat.']);
    expect(call.status).toBe('needs-you');
  });

  it('does not send a status question about the running task as a new turn', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    await handOff('d1', 'Research three hotels in Lisbon.');
    call.observeRun(run('r1'));
    await handOff('d2', 'How is it going?');
    expect(host.submitted).toHaveLength(1);
    expect(host.stopped).toBe(0);
  });

  it('hangs up on a bare stop phrase and leaves the running turn alone', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    fake.handlers!.onTranscript?.({ speaker: 'user', text: 'Stop.', startMs: 1, endMs: 2, utterance: 1 });
    await vi.advanceTimersByTimeAsync(3_500);
    expect(call.status).toBe('idle');
    expect(host.stopped).toBe(0);
  });

  it('reports a call the service ended', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    fake.handlers!.onClosed('connection_lost', null);
    expect(call.status).toBe('idle');
    expect(call.notice?.text).toContain('connection');
  });
});

describe('VoiceCall captions and notices', () => {
  const host: VoiceCallHost = {
    agentId: 'agent-alpha',
    seedHistory: async () => [],
    submit: async () => {},
    steer: async () => {},
    stop: async () => {},
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(100_000);
    Object.assign(fake, { handlers: null, spoken: [], notes: [], closed: 0, startError: null, window: [] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const voiceSays = (words: string, relayed = false) =>
    fake.handlers!.onTranscript?.({
      speaker: 'assistant',
      text: words,
      startMs: 0,
      endMs: 0,
      ...(relayed ? { relayed: true as const } : {}),
    });

  it('starts a new caption line after a pause and when the voice begins reading a reply', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    voiceSays('On it, ');
    voiceSays('checking.');
    expect(call.said).toBe('On it, checking.');
    vi.advanceTimersByTime(5_000);
    voiceSays('Still on it.');
    expect(call.said).toBe('Still on it.');
    voiceSays('Today is Thursday.', true);
    expect(call.said).toBe('Today is Thursday.');
  });

  it('shows the user\'s words in place of the voice\'s line', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    voiceSays('Hello there.');
    fake.handlers!.onTranscript?.({ speaker: 'user', text: 'What time ', startMs: 1, endMs: 2, utterance: 1 });
    fake.handlers!.onTranscript?.({ speaker: 'user', text: 'is it', startMs: 2, endMs: 3, utterance: 1 });
    expect(call.heard).toBe('What time is it');
    expect(call.said).toBe('');
  });

  it('says so when a call runs on the API key because the subscription could not take it', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    fake.handlers!.onAuthFallback?.({ detail: '', from: 'subscription', reason: 'quota', to: 'api_key' });
    expect(call.notice).toEqual({
      kind: 'info',
      text: 'GPT-Live is running on your API key for this call, billed per minute: your subscription was tried first and its allowance is used up.',
    });
  });

  it('stops sending the microphone while muted', async () => {
    const call = new VoiceCall(host);
    await call.start('gpt-live');
    call.toggleMute();
    expect(call.muted).toBe(true);
    call.end();
    expect(call.muted).toBe(false);
  });
});

/**
 * Stand-in gateway for the activity stream check: a message store the chat reads through
 * the mocked `get_session_messages` command, and a player that turns a scripted run into
 * the same events the Rust SSE client delivers. Like a real gateway, it stores the user's
 * message when the run starts and each step as it completes, so reloading the transcript
 * in the middle of a run returns part of the turn that is still streaming.
 */
import { applyRunStreamPayload, appendRunSteer, createInitialRunState } from '../lib/runs';
import { summarizeToolArgs } from '../lib/transcript';
import type { ActiveRunState, PersistedMessage, RunStreamPayload } from '../lib/types';
import { initialMessages, type ScriptStep } from './activityStreamFixtures';

let messages: PersistedMessage[] = initialMessages();
let nextId = 100;

export function storedMessages(): PersistedMessage[] {
  return messages;
}

export function resetStore(): void {
  messages = initialMessages();
  nextId = 100;
}

function store(message: Omit<PersistedMessage, 'id' | 'timestamp'>): void {
  messages = [...messages, { ...message, id: nextId, timestamp: Date.now() / 1000 }];
  nextId += 1;
}

export interface RunPlayer {
  runId: string;
  stop: () => void;
  steer: (text: string) => void;
  approve: () => void;
}

interface PlayOptions {
  prompt: string;
  steps: ScriptStep[];
  /** 1 plays at the scripted pace; larger is faster. */
  speed: number;
  onState: (run: ActiveRunState) => void;
  /** The run reached a terminal status. */
  onEnd: (run: ActiveRunState) => void;
}

let runSerial = 0;

export function playRun(options: PlayOptions): RunPlayer {
  runSerial += 1;
  const runId = `run-demo-${runSerial}`;
  let run = createInitialRunState({
    runId,
    agentId: 'agent-alpha',
    sessionId: 'session-demo',
    userText: options.prompt,
  });
  let seq = 0;
  let cancelled = false;
  let releaseApproval: (() => void) | null = null;

  const emit = (body: Record<string, unknown>) => {
    const payload: RunStreamPayload = {
      agentId: 'agent-alpha',
      runId,
      kind: 'frame',
      frame: { event: null, id: String(seq), data: JSON.stringify(body), json: { ...body, seq } },
      error: null,
    };
    seq += 1;
    run = applyRunStreamPayload(run, payload);
    options.onState(run);
  };
  const wait = (ms: number) =>
    new Promise<void>((resolve) => setTimeout(resolve, Math.max(10, ms / options.speed)));

  const finish = (body: Record<string, unknown>) => {
    emit(body);
    options.onEnd(run);
  };

  async function play() {
    options.onState(run);
    store({ role: 'user', content: options.prompt });
    await wait(400);
    if (cancelled) return;
    emit({ event: 'run.started' });

    let finalText = '';
    for (let stepIndex = 0; stepIndex < options.steps.length; stepIndex += 1) {
      const step = options.steps[stepIndex];
      await wait(700);
      if (cancelled) return;
      if (step.fail) {
        store({ role: 'assistant', content: step.fail, display_kind: 'failed_turn' });
        finish({ event: 'run.failed', error: step.fail });
        return;
      }

      // Like a session connection: reasoning arrives in pieces, before the text.
      if (step.reasoning && step.streamReasoning) {
        for (const chunk of step.reasoning.match(/[\s\S]{1,18}/g) ?? []) {
          emit({ event: 'reasoning.delta', delta: chunk });
          await wait(40);
          if (cancelled) return;
        }
      }
      if (step.text) {
        for (const chunk of step.text.match(/[\s\S]{1,14}/g) ?? []) {
          emit({ event: 'message.delta', delta: chunk });
          await wait(45);
          if (cancelled) return;
        }
      }
      // Like the HTTP API: reasoning is reported once the response is complete.
      if (step.reasoning && !step.streamReasoning) {
        emit({ event: 'reasoning.available', text: step.reasoning });
      }

      const tools = step.tools ?? [];
      const calls = tools.map((tool, toolIndex) => ({
        id: `${runId}-s${stepIndex}-t${toolIndex}`,
        type: 'function',
        function: { name: tool.name, arguments: JSON.stringify(tool.args) },
      }));
      store({
        role: 'assistant',
        content: step.text ?? '',
        reasoning: step.reasoning ?? null,
        tool_calls: calls.length > 0 ? calls : null,
        finish_reason: calls.length > 0 ? 'tool_calls' : 'stop',
      });
      if (tools.length === 0) finalText = step.text ?? '';

      for (let toolIndex = 0; toolIndex < tools.length; toolIndex += 1) {
        const tool = tools[toolIndex];
        const id = calls[toolIndex].id;
        if (tool.approval) {
          emit({
            event: 'approval.request',
            request_id: `req-${id}`,
            tool: tool.name,
            command: typeof tool.args.command === 'string' ? tool.args.command : null,
            description: 'This command deletes files.',
            choices: ['once', 'session', 'deny'],
          });
          await new Promise<void>((resolve) => {
            releaseApproval = resolve;
          });
          releaseApproval = null;
          if (cancelled) return;
          emit({ event: 'approval.responded' });
        }
        const startedAt = Date.now();
        emit({ event: 'tool.started', tool: tool.name, preview: summarizeToolArgs(tool.args), tool_call_id: id });
        await wait(tool.ms);
        if (cancelled) return;
        const result = typeof tool.result === 'string' ? tool.result : JSON.stringify(tool.result);
        emit({
          event: 'tool.completed',
          tool: tool.name,
          tool_call_id: id,
          duration: (Date.now() - startedAt) / 1000,
          error: Boolean(tool.error),
          preview: result.slice(0, 500),
        });
        store({ role: 'tool', tool_call_id: id, tool_name: tool.name, content: result });
      }
    }
    finish({ event: 'run.completed', output: finalText });
  }

  void play();

  return {
    runId,
    stop() {
      if (cancelled) return;
      cancelled = true;
      releaseApproval?.();
      // A stopped turn leaves a hidden row that only records the interruption.
      store({ role: 'assistant', content: '', display_kind: 'hidden', finish_reason: 'interrupted' });
      finish({ event: 'run.cancelled' });
    },
    steer(text: string) {
      if (cancelled) return;
      store({ role: 'user', content: text, display_kind: 'steer' });
      run = appendRunSteer(run, text);
      options.onState(run);
    },
    approve() {
      releaseApproval?.();
    },
  };
}

/**
 * Pure helpers for the sub-agent stream pane: what one worker's stream shows, and how the
 * chat stage makes room for the pane.
 *
 * Kept free of Svelte and DOM imports so the rules are plain to unit test.
 */

import { isSubagentActive, type SubagentState } from './subagents';
import { buildHistoryTurns } from './transcript';
import type { PersistedMessage } from './types';

export type SubagentStepState = 'running' | 'done' | 'error' | 'unknown';

/** One tool call of a worker, in the order it was made. */
export interface SubagentStreamStep {
  /** Stable key for keyed blocks and for remembering which steps are expanded. */
  id: string;
  name: string;
  /** One line saying what the call was for: an argument summary or the gateway's preview. */
  summary: string;
  state: SubagentStepState;
  /** Seconds the call took, when the stored transcript recorded both ends of it. */
  durationSec: number | null;
  /** Raw arguments, when the stored transcript has them. */
  args: string | null;
  /** Raw result, when the stored transcript has it. */
  result: string | null;
}

export interface SubagentStreamView {
  /** The task as it was assigned: the delegation prompt. */
  task: string;
  /** The worker's latest reasoning, or its last once it has finished. Empty for none. */
  reasoning: string;
  steps: SubagentStreamStep[];
  /** The returned output as markdown. Empty while the worker runs or when none is known. */
  output: string;
}

/**
 * What the stream pane shows for one worker.
 *
 * The worker's stored transcript, when the gateway has one, is the source for the task, the
 * reasoning, every tool call with its arguments, result and duration, and the final answer.
 * The roster row (built from live `subagent.*` events) fills in whatever the transcript does
 * not have yet: the steps a running worker has made since the transcript was read, its
 * current thought, and the summary it returned with. Without a transcript (a host on the
 * HTTP API, a gateway without the bridge plugin, a worker that has not stored anything) the
 * view is the roster row alone.
 */
export function buildSubagentStream(
  worker: SubagentState,
  messages: readonly PersistedMessage[] | null,
): SubagentStreamView {
  const active = isSubagentActive(worker.status);
  let task = '';
  let reasoning = '';
  let finalReply = '';
  const steps: SubagentStreamStep[] = [];
  // A gateway may hand out the same call id in two turns; step ids must still be unique.
  const seen = new Map<string, number>();
  const uniqueId = (id: string): string => {
    const count = seen.get(id) ?? 0;
    seen.set(id, count + 1);
    return count === 0 ? id : `${id}#${count + 1}`;
  };

  if (messages && messages.length > 0) {
    for (const turn of buildHistoryTurns([...messages])) {
      for (const block of turn.blocks) {
        if (block.kind === 'user') {
          if (!task && !block.steer && block.text.trim()) task = block.text.trim();
        } else if (block.kind === 'reply') {
          if (block.text.trim()) finalReply = block.text.trim();
        } else {
          for (const item of block.items) {
            if (item.kind === 'reasoning') {
              if (item.text.trim()) reasoning = item.text.trim();
            } else if (item.kind === 'tool') {
              steps.push({
                id: uniqueId(`t:${item.id}`),
                name: item.name,
                summary: item.summary,
                // A call without a result is still running while its worker is.
                state: item.state === 'unknown' && active ? 'running' : item.state,
                durationSec: item.durationSec,
                args: item.args,
                result: item.result,
              });
            }
          }
        }
      }
    }
  }

  // Steps the live events reported that the transcript read does not hold yet. They are the
  // newest ones, so they are taken from the end of the recent list.
  const known = Math.max(worker.toolCount, worker.recentTools.length);
  const missing = Math.min(Math.max(0, known - steps.length), worker.recentTools.length);
  if (missing > 0) {
    const tail = worker.recentTools.slice(worker.recentTools.length - missing);
    // Only the newest reported call of a running worker can still be in flight, and only
    // when the transcript has not already shown it as running.
    const inFlight = steps.some((step) => step.state === 'running');
    tail.forEach((step, index) => {
      const last = index === tail.length - 1;
      steps.push({
        id: `l:${step.at}:${index}`,
        name: step.tool,
        summary: step.preview.replace(/\s+/g, ' ').trim(),
        state: active && last && !inFlight ? 'running' : 'done',
        durationSec: null,
        args: null,
        result: null,
      });
    });
  }

  // A thought reported live is newer than anything stored while the worker runs.
  const liveThought = worker.lastThinking?.trim() ?? '';
  if (liveThought && (active || !reasoning)) reasoning = liveThought;

  return {
    task: task || worker.goal.trim(),
    reasoning,
    steps,
    output: active ? '' : finalReply || worker.summary?.trim() || '',
  };
}

/** The stream pane's width when the stage has the room. */
export const STREAM_PANE_WIDTH = 382;
/** The pane's distance from the stage's edges. */
export const STREAM_PANE_MARGIN = 16;
/** The gap between the stream pane and the agent pane beside it. */
const PANE_GAP = 10;
/** The room the agent pane takes when it is out: its island, tick and margin. */
const AGENT_PANE_ROOM = 390;
/** The least transcript that must stay clear for both panes to be out at once. */
const MIN_TRANSCRIPT_BESIDE_PANES = 280;
/** The least transcript worth moving aside; under it the stream pane covers the transcript. */
const MIN_TRANSCRIPT_BESIDE_STREAM = 420;

export interface SubagentStageLayout {
  /** The stream pane's width in pixels. */
  streamWidth: number;
  /** How far the agent pane stands off the stage's right edge (its `shift`). */
  agentPaneShift: number;
  /** The stage cannot hold both panes: the agent pane tucks itself (its `autoTuck`). */
  autoTuck: boolean;
  /** Extra room to leave on the transcript's right so it is read beside the stream pane. */
  transcriptInset: number;
}

/**
 * How the chat stage is laid out for a stream pane that is open or closed.
 *
 * `stageWidth` is the stage's measured width; 0 means it has not been measured, which is
 * treated as wide. Closed, nothing is reserved. Open, the agent pane glides left by the
 * stream pane's width; when the stage is too narrow to show both beside a readable strip of
 * transcript, the agent pane tucks instead, and when it is narrower still the transcript is
 * no longer moved aside and the stream pane lies over it.
 */
export function layoutSubagentStage(stageWidth: number, streamOpen: boolean): SubagentStageLayout {
  const measured = stageWidth > 0;
  const streamWidth = measured
    ? Math.max(0, Math.min(STREAM_PANE_WIDTH, stageWidth - STREAM_PANE_MARGIN * 2))
    : STREAM_PANE_WIDTH;
  if (!streamOpen) {
    return { streamWidth, agentPaneShift: 0, autoTuck: false, transcriptInset: 0 };
  }
  const reserved = streamWidth + STREAM_PANE_MARGIN;
  return {
    streamWidth,
    agentPaneShift: streamWidth + PANE_GAP,
    autoTuck: measured && stageWidth < reserved + AGENT_PANE_ROOM + MIN_TRANSCRIPT_BESIDE_PANES,
    transcriptInset:
      !measured || stageWidth - reserved >= MIN_TRANSCRIPT_BESIDE_STREAM ? reserved : 0,
  };
}

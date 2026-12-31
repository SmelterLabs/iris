/**
 * Pure helpers for the selected worker’s stream in the Agents tab.
 *
 * Kept free of Svelte and DOM imports so the rules are plain to unit test.
 */

import { isSubagentActive, type SubagentState, type SubagentToolStep } from './subagents';
import { buildHistoryTurns } from './transcript';
import type { PersistedMessage } from './types';

export type SubagentStepState = 'running' | 'done' | 'error' | 'unknown';

/** One tool call of a worker, in the order it was made. */
export interface SubagentStreamStep {
  /** Stable key for keyed blocks and for remembering which steps are expanded. */
  id: string;
  /**
   * The id this step had while only the live events knew it, when the stored transcript has
   * caught up with it since. What was remembered under that id (an opened step) still
   * applies.
   */
  liveId?: string;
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

export interface SubagentStreamTurn {
  /** Stable key for keyed blocks. */
  id: string;
  /** User prompt that opened or steered this turn, if any. */
  prompt: string;
  /** True when the prompt came from a mid-run steer (`block.steer`). */
  steer: boolean;
  /** True for the opening task turn. */
  initial: boolean;
  /** Latest reasoning within this turn. Empty for none. */
  reasoning: string;
  /** Tool calls made during this turn, in chronological order. */
  steps: SubagentStreamStep[];
  /** Assistant reply for this turn. Empty while the latest turn is still active. */
  output: string;
}

export interface SubagentStreamView {
  /** The task as it was assigned: the delegation prompt. */
  task: string;
  /** The worker's latest reasoning, or its last once it has finished. Empty for none. */
  reasoning: string;
  steps: SubagentStreamStep[];
  /** The returned output as markdown. Empty while the worker runs or when none is known. */
  output: string;
  /** Chronological turns (initial task plus any steers or follow-up replies). */
  turns: SubagentStreamTurn[];
}

export interface SubagentStreamOptions {
  /**
   * The messages are the whole transcript, from the task on. False when they are only its
   * newest page (the gateway offered older rows): the worker's step count then says nothing
   * about how many steps the page is behind.
   */
  complete?: boolean;
}

/** The id of a step known from a live event: its tool and the moment it was reported. */
function liveStepIds(live: readonly SubagentToolStep[]): string[] {
  const seen = new Map<string, number>();
  return live.map((step) => {
    const base = `l:${step.at}:${step.tool}`;
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    return count === 0 ? base : `${base}#${count + 1}`;
  });
}

const oneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** Whether a live preview and a stored argument summary describe the same call. */
function sameCall(preview: string, summary: string): boolean {
  const a = oneLine(preview).replace(/…$/, '').toLowerCase();
  const b = oneLine(summary).replace(/…$/, '').toLowerCase();
  return a !== '' && b !== '' && (a.includes(b) || b.includes(a));
}

/**
 * Lines the live steps up with the stored ones: `offset` is how many of the newest live
 * steps the transcript does not hold yet (negative when the transcript is ahead of the live
 * list). Null when the two cannot be the same run of calls.
 *
 * The two lists share no ids, so a step is identified by its tool and its place in the
 * order: an offset is possible when every step of the overlap names the same tool. Among
 * the possible offsets the one whose calls agree most often wins (`sameCall`), then the one
 * nearest to `hint`, then the smallest, so a step is not shown twice.
 */
function alignLiveSteps(
  stored: readonly SubagentStreamStep[],
  live: readonly SubagentToolStep[],
  hint: number | null,
): number | null {
  const n = stored.length;
  const m = live.length;
  let best: { offset: number; score: number } | null = null;
  for (let offset = -(n - 1); offset < m; offset += 1) {
    // Stored step `n - 1 - behind - i` is live step `m - 1 - ahead - i`.
    const ahead = Math.max(0, offset);
    const behind = Math.max(0, -offset);
    const overlap = Math.min(n - behind, m - ahead);
    let score = 0;
    let possible = overlap > 0;
    for (let i = 0; possible && i < overlap; i += 1) {
      const s = stored[n - 1 - behind - i];
      const l = live[m - 1 - ahead - i];
      if (s.name !== l.tool) possible = false;
      else if (sameCall(l.preview, s.summary)) score += 1;
    }
    if (!possible) continue;
    const nearer = (a: number, b: number) =>
      hint !== null && Math.abs(a - hint) !== Math.abs(b - hint)
        ? Math.abs(a - hint) < Math.abs(b - hint)
        : Math.abs(a) < Math.abs(b);
    if (!best || score > best.score || (score === best.score && nearer(offset, best.offset))) {
      best = { offset, score };
    }
  }
  return best ? best.offset : null;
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
 *
 * Only what is in flight spins. In the transcript that is a call of the newest assistant
 * message with no result yet, and only while no live step is newer than the transcript; of
 * the live steps it is the newest one. A stored call that a newer live step has overtaken
 * has finished, and reads as done until the next read brings its result.
 */
export function buildSubagentStream(
  worker: SubagentState,
  messages: readonly PersistedMessage[] | null,
  options: SubagentStreamOptions = {},
): SubagentStreamView {
  const active = isSubagentActive(worker.status);
  const complete = options.complete ?? true;
  let task = '';
  let reasoning = '';
  let lastReply = '';
  /** The reply after which no tool was called: the answer, and not a remark on the way. */
  let closingReply = '';
  const steps: SubagentStreamStep[] = [];
  // A gateway may hand out the same call id in two turns; step ids must still be unique.
  const seen = new Map<string, number>();
  const uniqueId = (id: string): string => {
    const count = seen.get(id) ?? 0;
    seen.set(id, count + 1);
    return count === 0 ? id : `${id}#${count + 1}`;
  };

  interface DraftTurn {
    id: string;
    prompt: string;
    steer: boolean;
    initial: boolean;
    reasoning: string;
    steps: SubagentStreamStep[];
    lastReply: string;
    closingReply: string;
    hasContent: boolean;
  }

  let turnSeq = 0;
  const newDraft = (prompt: string, steer: boolean, initial: boolean): DraftTurn => ({
    id: `turn:${turnSeq++}`,
    prompt,
    steer,
    initial,
    reasoning: '',
    steps: [],
    lastReply: '',
    closingReply: '',
    hasContent: Boolean(prompt),
  });

  const draftTurns: DraftTurn[] = [];
  let current: DraftTurn | null = null;
  const ensureTurn = (): DraftTurn => {
    if (!current) {
      current = newDraft('', false, draftTurns.length === 0);
      draftTurns.push(current);
    }
    return current;
  };

  if (messages && messages.length > 0) {
    for (const turn of buildHistoryTurns([...messages], { openEnded: active })) {
      for (const block of turn.blocks) {
        if (block.kind === 'user') {
          const text = block.text.trim();
          if (!text) continue;
          if (complete && !task && !block.steer) task = text;
          if (complete && !current && !block.steer) {
            current = newDraft(text, false, true);
            draftTurns.push(current);
          } else if (complete && current && !current.hasContent && !block.steer && current.initial) {
            current.prompt = text;
            current.hasContent = true;
          } else {
            if (draftTurns.length === 0) {
              draftTurns.push(newDraft(worker.goal.trim(), false, true));
            }
            current = newDraft(text, Boolean(block.steer), false);
            draftTurns.push(current);
          }
        } else if (block.kind === 'reply') {
          const text = block.text.trim();
          if (!text) continue;
          lastReply = closingReply = text;
          const target = ensureTurn();
          target.lastReply = target.closingReply = text;
          target.hasContent = true;
        } else {
          for (const item of block.items) {
            if (item.kind === 'reasoning') {
              const text = item.text.trim();
              if (!text) continue;
              reasoning = text;
              const target = ensureTurn();
              target.reasoning = text;
              target.hasContent = true;
            } else if (item.kind === 'tool') {
              closingReply = '';
              // A page that starts between a call and its result has the result alone. Its
              // step is on the page before; here it would be a line with no name.
              if (!complete && steps.length === 0 && item.args === null && !item.summary) continue;
              const step: SubagentStreamStep = {
                id: uniqueId(`t:${item.id}`),
                name: item.name,
                summary: item.summary,
                state: item.state,
                durationSec: item.durationSec,
                args: item.args,
                result: item.result,
              };
              steps.push(step);
              const target = ensureTurn();
              target.closingReply = '';
              target.steps.push(step);
              target.hasContent = true;
            }
          }
        }
      }
    }
  }

  if (draftTurns.length === 0) {
    current = newDraft(worker.goal.trim(), false, true);
    draftTurns.push(current);
  } else if (draftTurns[0].initial && !draftTurns[0].prompt) {
    draftTurns[0].prompt = worker.goal.trim();
  }

  const latestTurn = draftTurns[draftTurns.length - 1];

  // Steps the live events reported that the transcript read does not hold yet. Which they
  // are is decided by lining the two lists up, never by counting alone: the transcript may
  // be only the newest page of a long run, and the live list only its last steps.
  const live = worker.recentTools;
  const stored = steps.length;
  if (live.length > 0) {
    const liveIds = liveStepIds(live);
    const behindByCount = Math.max(worker.toolCount, live.length) - stored;
    let fresh: number;
    if (stored === 0) {
      fresh = live.length;
    } else {
      const hint = complete ? Math.min(Math.max(0, behindByCount), live.length) : null;
      const offset = alignLiveSteps(steps, live, hint);
      if (offset === null) {
        // Not the same run of calls as far as can be told. A whole transcript can still be
        // counted against; a page of one is the newest there is, and nothing is added.
        fresh = complete ? Math.min(Math.max(0, behindByCount), live.length) : 0;
      } else {
        fresh = Math.max(0, offset);
        // A stored step that was first seen live keeps what was remembered for it.
        const behind = Math.max(0, -offset);
        const overlap = Math.min(stored - behind, live.length - fresh);
        for (let i = 0; i < overlap; i += 1) {
          steps[stored - 1 - behind - i].liveId = liveIds[live.length - 1 - fresh - i];
        }
      }
    }
    if (fresh > 0) {
      // The transcript is behind: what it shows as in flight has been answered since, as a
      // worker starts its next call only once the last one is back.
      for (const step of steps) if (step.state === 'running') step.state = 'done';
      for (let index = live.length - fresh; index < live.length; index += 1) {
        const liveStep: SubagentStreamStep = {
          id: liveIds[index],
          name: live[index].tool,
          summary: oneLine(live[index].preview),
          // Only the newest reported call of a running worker can still be in flight.
          state: active && index === live.length - 1 ? 'running' : 'done',
          durationSec: null,
          args: null,
          result: null,
        };
        steps.push(liveStep);
        latestTurn.steps.push(liveStep);
      }
    }
  }

  // A thought reported live is newer than anything stored while the worker runs.
  const liveThought = worker.lastThinking?.trim() ?? '';
  if (liveThought && (active || !reasoning)) reasoning = liveThought;
  if (liveThought && (active || !latestTurn.reasoning)) latestTurn.reasoning = liveThought;

  const finalOutput = active ? '' : closingReply || worker.summary?.trim() || lastReply;
  const turns: SubagentStreamTurn[] = draftTurns.map((draft, index) => {
    const isLast = index === draftTurns.length - 1;
    const output = isLast
      ? active
        ? ''
        : draft.closingReply || worker.summary?.trim() || draft.lastReply
      : draft.closingReply || draft.lastReply;
    return {
      id: draft.id,
      prompt: draft.prompt,
      steer: draft.steer,
      initial: draft.initial,
      reasoning: draft.reasoning,
      steps: draft.steps,
      output,
    };
  });

  return {
    task: task || worker.goal.trim(),
    reasoning,
    steps,
    output: finalOutput,
    turns,
  };
}

/** How many finished steps stay in view under the folded ones. */
export const STREAM_RECENT_STEPS = 3;

export interface SubagentStepGroups {
  /** Older finished steps, folded into one line until it is opened. In order. */
  folded: SubagentStreamStep[];
  /** Steps shown one to a line: those in flight, the newest finished ones, and pinned ones. */
  shown: SubagentStreamStep[];
  /** The folded line: `18 completed steps (11 read_file, 7 search_files)`. Empty for none. */
  summary: string;
  /** How many of the folded steps failed. */
  failed: number;
}

/**
 * Splits a worker's steps into the older ones, folded into one summary line, and the ones
 * that stay in view: every step in flight, the newest `keep` finished ones, and the steps
 * in `pinned` (the ones the reader has opened, which must not fold away while they are
 * read). Fewer than two older steps are not worth a line of their own and stay in view.
 */
export function groupSubagentSteps(
  steps: readonly SubagentStreamStep[],
  pinned: ReadonlySet<string> = new Set(),
  keep = STREAM_RECENT_STEPS,
): SubagentStepGroups {
  const finished = steps.filter((step) => step.state !== 'running');
  const recent = new Set(finished.slice(Math.max(0, finished.length - keep)).map((step) => step.id));
  const isPinned = (step: SubagentStreamStep) =>
    pinned.has(step.id) || (step.liveId !== undefined && pinned.has(step.liveId));
  const folds = (step: SubagentStreamStep) =>
    step.state !== 'running' && !recent.has(step.id) && !isPinned(step);
  const folded = steps.filter(folds);
  if (folded.length < 2) return { folded: [], shown: [...steps], summary: '', failed: 0 };

  const counts = new Map<string, number>();
  for (const step of folded) counts.set(step.name, (counts.get(step.name) ?? 0) + 1);
  // The most used tools first; tools used equally often keep the order they first ran in.
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const named = ranked.slice(0, 3).map(([name, count]) => `${count} ${name}`);
  const rest = ranked.slice(3).reduce((sum, [, count]) => sum + count, 0);
  if (rest > 0) named.push(`${rest} other`);
  const failed = folded.filter((step) => step.state === 'error').length;
  const allDone = folded.every((step) => step.state === 'done');
  return {
    folded,
    shown: steps.filter((step) => !folds(step)),
    summary: `${folded.length} ${allDone ? 'completed' : 'earlier'} steps (${named.join(', ')})`,
    failed,
  };
}

/** A reader this close to the end of the stream, in pixels, is still following it. */
export const STREAM_FOLLOW_SLACK = 48;

/** Whether a scrolled element shows its end, give or take `STREAM_FOLLOW_SLACK`. */
export function isNearStreamEnd(el: { scrollTop: number; scrollHeight: number; clientHeight: number }): boolean {
  return el.scrollHeight - el.scrollTop - el.clientHeight <= STREAM_FOLLOW_SLACK;
}

/**
 * Stored rows of a worker's transcript, older pages first, with every row once. `older` are
 * pages read back from the newest page's cursor; a row both hold is taken from `latest`,
 * which was read last.
 */
export function mergeTranscriptPages(
  older: readonly PersistedMessage[],
  latest: readonly PersistedMessage[],
): PersistedMessage[] {
  if (older.length === 0) return [...latest];
  const fresh = new Set(latest.map((msg) => msg.id).filter((id) => id !== undefined && id !== null));
  return [...older.filter((msg) => msg.id === undefined || msg.id === null || !fresh.has(msg.id)), ...latest];
}

/**
 * The rows of `earlier` that a newer read of the latest page no longer holds: those before
 * the first row the two reads share. Null when they share none, so the newer read does not
 * continue the earlier one. A running worker's latest page slides forward with every read;
 * a pane that holds the pages before it keeps these rows, or they would be lost between the
 * two with no cursor to read them again.
 *
 * Rows are matched by id. Rows without one (the gateway's tool and synthetic rows) directly
 * before the first shared row are matched by content, so one that both reads hold is not
 * kept twice.
 */
export function transcriptRowsLeftBehind(
  earlier: readonly PersistedMessage[],
  later: readonly PersistedMessage[],
): PersistedMessage[] | null {
  const hasId = (msg: PersistedMessage) => msg.id !== undefined && msg.id !== null;
  const at = new Map<PersistedMessage['id'], number>();
  later.forEach((msg, index) => {
    if (hasId(msg) && !at.has(msg.id)) at.set(msg.id, index);
  });
  let cut = earlier.findIndex((msg) => hasId(msg) && at.has(msg.id));
  if (cut < 0) return null;
  let match = at.get(earlier[cut].id) as number;
  while (
    cut > 0 &&
    match > 0 &&
    !hasId(earlier[cut - 1]) &&
    !hasId(later[match - 1]) &&
    JSON.stringify(earlier[cut - 1]) === JSON.stringify(later[match - 1])
  ) {
    cut -= 1;
    match -= 1;
  }
  return earlier.slice(0, cut);
}

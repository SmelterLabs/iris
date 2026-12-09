import type { RunTiming, TurnRate } from './types';

/**
 * Measures when a run was generating output, from its event stream, so tokens per second can
 * exclude everything that is not generation: the wait for the first token of each model call,
 * tool execution, and time spent waiting for an approval.
 *
 * A run alternates between waiting and generating. A generating stretch opens at the first
 * streamed token after the run starts or after a tool, and closes when the model hands over to
 * a tool, asks for approval, or the run ends. Times come from the gateway's own event
 * timestamps, so a burst of replayed events after a reconnect measures the same as a live one.
 *
 * Time to first token is the one figure measured on this computer's clock: from sending the
 * message to the first token arriving. The gateway's stream has no event that marks the start
 * of a run, and the two clocks need not agree, so both ends are taken locally.
 */

/** Rough characters per token, used only for the estimate shown while a turn is streaming. */
const CHARS_PER_TOKEN = 4;
/** Below this much generating time a rate is noise, not a measurement. */
const MIN_FINAL_GENERATION_MS = 200;
const MIN_LIVE_GENERATION_MS = 500;
const MIN_LIVE_CHARS = 40;

export type TimingSignal =
  /** Any event that carries no timing meaning of its own. */
  | 'other'
  /** Streamed answer or reasoning text. */
  | 'token'
  /** The model stopped generating: a tool started or an approval is needed. */
  | 'pause'
  /** The run reached a terminal state. */
  | 'end';

export function createRunTiming(sentAtMs: number | null = null): RunTiming {
  return {
    sentAt: sentAtMs,
    firstTokenSeenAt: null,
    phaseTokenAt: null,
    generationMs: 0,
    streamedChars: 0,
    lastEventAt: null,
    approximate: false,
  };
}

/** The gateway's timestamp for an event (epoch seconds), else the local arrival time. */
export function eventTimeMs(data: Record<string, unknown>, nowMs: number): number {
  const stamp = data.timestamp;
  return typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0 ? stamp * 1000 : nowMs;
}

function closePhase(timing: RunTiming, atMs: number): RunTiming {
  if (timing.phaseTokenAt === null) return timing;
  return {
    ...timing,
    generationMs: timing.generationMs + Math.max(0, atMs - timing.phaseTokenAt),
    phaseTokenAt: null,
  };
}

/**
 * Folds one event into the timing. `atMs` is the event's time on the gateway's clock,
 * `arrivedAtMs` the local time it arrived, and `chars` the length of the text a `token`
 * event carried.
 */
export function advanceRunTiming(
  prev: RunTiming,
  signal: TimingSignal,
  atMs: number,
  chars = 0,
  arrivedAtMs: number = atMs,
): RunTiming {
  // A clock that steps backwards (out-of-order frames) never produces negative time.
  const at = prev.lastEventAt === null ? atMs : Math.max(atMs, prev.lastEventAt);
  let next: RunTiming = { ...prev, lastEventAt: at };
  if (signal === 'token') {
    next.streamedChars = prev.streamedChars + Math.max(0, chars);
    if (next.phaseTokenAt === null) next.phaseTokenAt = at;
    if (next.firstTokenSeenAt === null) next.firstTokenSeenAt = arrivedAtMs;
  } else if (signal === 'pause' || signal === 'end') {
    next = closePhase(next, at);
  }
  return next;
}

/**
 * Ends the timing for a run whose terminal state was learned by polling instead of from the
 * stream. The open stretch is closed at the last event seen, and the result is marked
 * approximate because the true end is unknown.
 */
export function endRunTimingWithoutStream(prev: RunTiming): RunTiming {
  if (prev.phaseTokenAt === null) return prev;
  return { ...closePhase(prev, prev.lastEventAt ?? prev.phaseTokenAt), approximate: true };
}

/** Generating time so far, counting an open stretch up to the last event seen. */
export function generationMsSoFar(timing: RunTiming): number {
  const open =
    timing.phaseTokenAt !== null && timing.lastEventAt !== null
      ? Math.max(0, timing.lastEventAt - timing.phaseTokenAt)
      : 0;
  return timing.generationMs + open;
}

export function timeToFirstTokenMs(timing: RunTiming): number | null {
  if (timing.sentAt === null || timing.firstTokenSeenAt === null) return null;
  return Math.max(0, timing.firstTokenSeenAt - timing.sentAt);
}

/**
 * The rate of a finished turn: reported output tokens over generating time. Null when the
 * turn reported no output tokens or streamed too briefly to measure.
 */
export function finalTurnRate(timing: RunTiming, outputTokens: number | null | undefined): TurnRate | null {
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) {
    return null;
  }
  const generationMs = generationMsSoFar(timing);
  if (generationMs < MIN_FINAL_GENERATION_MS) return null;
  return {
    tokensPerSecond: outputTokens / (generationMs / 1000),
    approximate: timing.approximate,
    timeToFirstTokenMs: timeToFirstTokenMs(timing),
    outputTokens,
    generationMs,
  };
}

/**
 * The rate of a turn that is still streaming. The gateway reports token counts only when the
 * turn ends, so this estimates them from the streamed text and is always approximate.
 */
export function liveTurnRate(timing: RunTiming): TurnRate | null {
  const generationMs = generationMsSoFar(timing);
  if (generationMs < MIN_LIVE_GENERATION_MS || timing.streamedChars < MIN_LIVE_CHARS) return null;
  const outputTokens = timing.streamedChars / CHARS_PER_TOKEN;
  return {
    tokensPerSecond: outputTokens / (generationMs / 1000),
    approximate: true,
    timeToFirstTokenMs: timeToFirstTokenMs(timing),
    outputTokens: Math.round(outputTokens),
    generationMs,
  };
}

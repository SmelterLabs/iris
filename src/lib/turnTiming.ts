import type { RunTiming, TurnRate } from './types';

/**
 * Measures both streamed generation time and active model time from a run's event stream so
 * tokens per second stays accurate across pure streamed replies, reasoning models, multi-tool
 * turns, and non-streamed / buffered providers.
 *
 * Two durations are tracked:
 * - `generationMs`: spans of streamed token deltas (`message.delta`, `assistant.delta`,
 *   `reasoning.delta`), excluding the wait for the first token and any tool/approval/question
 *   pauses. Used for exact streamed rates when the turn's reported `output_tokens` is
 *   consistent with the streamed text and no unstreamed tool/reasoning work dominated.
 * - `modelActiveMs`: active model time from turn start through turn end, excluding tool
 *   execution, sub-agent waits, approval prompts, and clarify questions. Used as an honest
 *   effective rate (`~t/s`, `basis: 'model_time'`) for multi-tool turns, hidden reasoning,
 *   single-chunk replies, and buffered bursts so Iris neither prints inflated spikes nor
 *   falls back to `— t/s` unnecessarily.
 *
 * Times come from the gateway's own event timestamps when present, else the local arrival
 * clock. Joined mid-flight runs without gateway-timestamped start events are marked
 * non-measurable rather than fabricating high rates from replay bursts.
 */

/** Rough characters per token, used for live streaming estimates and mismatch detection. */
const CHARS_PER_TOKEN = 4;
/** Minimum streamed delta duration required to report an exact streamed generation rate. */
const MIN_FINAL_GENERATION_MS = 250;
/** Minimum active model time required to report an effective model-time rate. */
const MIN_FINAL_MODEL_ACTIVE_MS = 200;
const MIN_LIVE_GENERATION_MS = 500;
const MIN_LIVE_CHARS = 40;
/**
 * Maximum ratio of reported `output_tokens` to rough streamed-character token estimate
 * before concluding unstreamed reasoning or tool-call output dominated `output_tokens`.
 */
const MAX_STREAM_TOKEN_RATIO = 2.5;

export type TimingSignal =
  /** The run began executing on the gateway (`run.started`, `message.start`). */
  | 'start'
  /** Any event that carries no timing meaning of its own. */
  | 'other'
  /** Streamed answer or reasoning text. */
  | 'token'
  /** The model stopped generating: a tool, sub-agent, approval, or clarify prompt opened. */
  | 'pause'
  /** All open tools, sub-agents, approvals, and clarify prompts finished; model resumes. */
  | 'resume'
  /** The run reached a terminal state. */
  | 'end';

export interface CreateRunTimingOptions {
  /** True when Iris joined a turn that was already in progress (start time is unknown). */
  joined?: boolean;
}

export interface AdvanceRunTimingOptions {
  /** True when `atMs` came from the gateway's own `timestamp` field rather than the local clock. */
  fromGatewayTimestamp?: boolean;
  /** True when this event is a streamed `reasoning.delta` chunk. */
  isReasoningDelta?: boolean;
  /** True when this event reflects output whose generation time was not streamed token-by-token. */
  unstreamedOutput?: boolean;
  /** True when this `token` event is a single summary block (`reasoning.available`), not a delta chunk. */
  isSummaryBlock?: boolean;
}

export function createRunTiming(
  sentAtMs: number | null = null,
  options: CreateRunTimingOptions = {},
): RunTiming {
  const joined = Boolean(options.joined);
  return {
    sentAt: joined ? null : sentAtMs,
    firstTokenSeenAt: null,
    phaseTokenAt: null,
    generationMs: 0,
    modelPhaseAt: null,
    modelActiveMs: 0,
    paused: false,
    streamedChars: 0,
    tokenEvents: 0,
    sawReasoningDelta: false,
    hadUnstreamedOutput: false,
    joined,
    sawGatewayTimestamp: false,
    sawStartWithGatewayTimestamp: false,
    lastEventAt: null,
    approximate: false,
  };
}

/**
 * Extracts the event's timestamp in milliseconds plus whether it came from the gateway's
 * own `timestamp` field (epoch seconds) or fell back to the local arrival clock.
 */
export function eventTime(
  data: Record<string, unknown>,
  nowMs: number,
): { atMs: number; fromGateway: boolean } {
  const stamp = data.timestamp;
  if (typeof stamp === 'number' && Number.isFinite(stamp) && stamp > 0) {
    return { atMs: stamp * 1000, fromGateway: true };
  }
  return { atMs: nowMs, fromGateway: false };
}

/** The gateway's timestamp for an event (epoch seconds), else the local arrival time. */
export function eventTimeMs(data: Record<string, unknown>, nowMs: number): number {
  return eventTime(data, nowMs).atMs;
}

function closeTokenPhase(timing: RunTiming, atMs: number): RunTiming {
  if (timing.phaseTokenAt === null) return timing;
  return {
    ...timing,
    generationMs: timing.generationMs + Math.max(0, atMs - timing.phaseTokenAt),
    phaseTokenAt: null,
  };
}

function closeModelPhase(timing: RunTiming, atMs: number): RunTiming {
  if (timing.modelPhaseAt === null) return timing;
  return {
    ...timing,
    modelActiveMs: timing.modelActiveMs + Math.max(0, atMs - timing.modelPhaseAt),
    modelPhaseAt: null,
  };
}

/**
 * Folds one event into the timing. `atMs` is the event's time on the gateway's clock
 * (or local arrival time when absent), `arrivedAtMs` is the local time it arrived, and
 * `chars` is the length of the text a `token` event carried.
 */
export function advanceRunTiming(
  prev: RunTiming,
  signal: TimingSignal,
  atMs: number,
  chars = 0,
  arrivedAtMs: number = atMs,
  options: AdvanceRunTimingOptions = {},
): RunTiming {
  // A clock that steps backwards (out-of-order frames) never produces negative time.
  const at = prev.lastEventAt === null ? atMs : Math.max(atMs, prev.lastEventAt);
  const sawGateway = prev.sawGatewayTimestamp || Boolean(options.fromGatewayTimestamp);
  // Only anchor active model time to local `sentAt` when events are on the same local clock.
  const onLocalClock = !sawGateway && atMs === arrivedAtMs;

  let next: RunTiming = {
    ...prev,
    lastEventAt: at,
    sawGatewayTimestamp: sawGateway,
    sawReasoningDelta: prev.sawReasoningDelta || Boolean(options.isReasoningDelta),
    hadUnstreamedOutput: prev.hadUnstreamedOutput || Boolean(options.unstreamedOutput),
  };

  const canAnchorToSentAt =
    !prev.paused &&
    next.modelPhaseAt === null &&
    next.modelActiveMs === 0 &&
    onLocalClock &&
    !next.joined &&
    next.sentAt !== null &&
    at >= next.sentAt;

  if (signal === 'start') {
    if (options.fromGatewayTimestamp) {
      next.sawStartWithGatewayTimestamp = true;
    }
    next.paused = false;
    if (next.modelPhaseAt === null) {
      next.modelPhaseAt = at;
    }
  } else if (signal === 'token') {
    next.streamedChars = prev.streamedChars + Math.max(0, chars);
    if (!options.isSummaryBlock) {
      next.tokenEvents = prev.tokenEvents + 1;
    }
    if (next.phaseTokenAt === null) next.phaseTokenAt = at;
    if (next.firstTokenSeenAt === null) next.firstTokenSeenAt = arrivedAtMs;
    if (next.paused) {
      // Model started producing output again (e.g. while an async sub-agent runs in the background).
      next.paused = false;
      next.modelPhaseAt = at;
    } else if (next.modelPhaseAt === null) {
      next.modelPhaseAt = canAnchorToSentAt ? next.sentAt : at;
    }
  } else if (signal === 'pause') {
    next = closeTokenPhase(next, at);
    if (canAnchorToSentAt) {
      next.modelPhaseAt = next.sentAt;
    }
    next = closeModelPhase(next, at);
    next.paused = true;
  } else if (signal === 'resume') {
    if (prev.paused) {
      next.paused = false;
      next.modelPhaseAt = at;
    }
  } else if (signal === 'end') {
    next = closeTokenPhase(next, at);
    if (canAnchorToSentAt) {
      next.modelPhaseAt = next.sentAt;
    }
    next = closeModelPhase(next, at);
    next.paused = false;
  }

  return next;
}

/**
 * Ends the timing for a run whose terminal state was learned by polling instead of from the
 * stream. Any open stretch is closed at the last event seen, and the result is marked
 * approximate because the true end is unknown.
 */
export function endRunTimingWithoutStream(prev: RunTiming): RunTiming {
  if (prev.phaseTokenAt === null && prev.modelPhaseAt === null) return prev;
  const at = prev.lastEventAt ?? prev.phaseTokenAt ?? prev.modelPhaseAt ?? 0;
  let next = closeTokenPhase(prev, at);
  next = closeModelPhase(next, at);
  return { ...next, paused: false, approximate: true };
}

/** Streamed generating time so far, counting an open stretch up to the last event seen. */
export function generationMsSoFar(timing: RunTiming): number {
  const open =
    timing.phaseTokenAt !== null && timing.lastEventAt !== null
      ? Math.max(0, timing.lastEventAt - timing.phaseTokenAt)
      : 0;
  return timing.generationMs + open;
}

/** Active model time so far, counting an open active stretch up to the last event seen. */
export function modelActiveMsSoFar(timing: RunTiming): number {
  const open =
    timing.modelPhaseAt !== null && timing.lastEventAt !== null
      ? Math.max(0, timing.lastEventAt - timing.modelPhaseAt)
      : 0;
  return timing.modelActiveMs + open;
}

export function timeToFirstTokenMs(timing: RunTiming): number | null {
  if (timing.sentAt === null || timing.firstTokenSeenAt === null) return null;
  return Math.max(0, timing.firstTokenSeenAt - timing.sentAt);
}

/**
 * The rate of a finished turn:
 * - Uses exact streamed generation rate (`basis: 'stream'`) only when multiple token deltas
 *   streamed for at least `MIN_FINAL_GENERATION_MS`, no tool calls or unstreamed reasoning
 *   summaries occurred, streamed characters are consistent with reported `output_tokens`,
 *   and delivery was not a short buffered burst at the end of a long model call.
 * - Otherwise falls back to effective output tokens per second over active model time
 *   (`basis: 'model_time'`, `approximate: true`), excluding tool, sub-agent, approval, and
 *   question waits.
 * - Returns null when output tokens are missing, the run was joined mid-flight without a
 *   gateway-timestamped start, or measurable active time is below `MIN_FINAL_MODEL_ACTIVE_MS`.
 */
export function finalTurnRate(timing: RunTiming, outputTokens: number | null | undefined): TurnRate | null {
  if (typeof outputTokens !== 'number' || !Number.isFinite(outputTokens) || outputTokens <= 0) {
    return null;
  }

  // Joined / replayed runs whose start time was not observed on the gateway clock cannot be
  // timed honestly; returning null avoids fabricating bogus spikes from replay bursts.
  if (timing.joined && !timing.sawStartWithGatewayTimestamp) {
    return null;
  }

  const generationMs = generationMsSoFar(timing);
  const modelActiveMs = modelActiveMsSoFar(timing);
  const ttft = timeToFirstTokenMs(timing);

  const estimatedStreamedTokens = timing.streamedChars / CHARS_PER_TOKEN;
  const streamMatchesOutput =
    timing.streamedChars > 0 && outputTokens <= estimatedStreamedTokens * MAX_STREAM_TOKEN_RATIO;

  const streamRate = generationMs > 0 ? outputTokens / (generationMs / 1000) : Number.POSITIVE_INFINITY;
  const isBufferedBurst =
    (streamRate > 300 && generationMs < 1500 && modelActiveMs > generationMs * 2.5) ||
    (streamRate > 200 && generationMs < 1000 && timing.tokenEvents <= 4 && modelActiveMs > generationMs * 3) ||
    (streamRate > 2500 && (timing.tokenEvents < 20 || outputTokens / Math.max(1, timing.tokenEvents) > 10));

  const canUseStreamRate =
    generationMs >= MIN_FINAL_GENERATION_MS &&
    timing.tokenEvents >= 2 &&
    !timing.hadUnstreamedOutput &&
    streamMatchesOutput &&
    !isBufferedBurst;

  if (canUseStreamRate) {
    return {
      tokensPerSecond: streamRate,
      approximate: timing.approximate,
      basis: 'stream',
      timeToFirstTokenMs: ttft,
      outputTokens,
      generationMs,
    };
  }

  if (modelActiveMs >= MIN_FINAL_MODEL_ACTIVE_MS) {
    return {
      tokensPerSecond: outputTokens / (modelActiveMs / 1000),
      approximate: true,
      basis: 'model_time',
      timeToFirstTokenMs: ttft,
      outputTokens,
      generationMs: modelActiveMs,
    };
  }

  return null;
}

/**
 * The rate of a turn that is still streaming. The gateway reports token counts only when the
 * turn ends, so this estimates them from the streamed text (including streamed reasoning)
 * and is always approximate.
 */
export function liveTurnRate(timing: RunTiming): TurnRate | null {
  if (timing.joined && !timing.sawStartWithGatewayTimestamp) return null;
  const generationMs = generationMsSoFar(timing);
  if (
    generationMs < MIN_LIVE_GENERATION_MS ||
    timing.streamedChars < MIN_LIVE_CHARS ||
    timing.tokenEvents < 2
  ) {
    return null;
  }
  const outputTokens = timing.streamedChars / CHARS_PER_TOKEN;
  return {
    tokensPerSecond: outputTokens / (generationMs / 1000),
    approximate: true,
    basis: 'live_estimate',
    timeToFirstTokenMs: timeToFirstTokenMs(timing),
    outputTokens: Math.round(outputTokens),
    generationMs,
  };
}

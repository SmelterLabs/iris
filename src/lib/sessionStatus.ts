/**
 * What the sidebar shows for a session: which status symbol, and the same thing in words.
 * Plain TypeScript with no Svelte or DOM dependency (tests in `sessionStatus.test.ts`).
 */
import { isRunTerminal } from './runs';
import type {
  ActiveRunState,
  SessionActivity,
  SessionStatus,
  SessionSummary,
} from './types';

/** The symbols of the session list. `read` draws nothing and keeps its slot empty. */
export type SessionSymbol =
  | 'approval'
  | 'failed'
  | 'queued'
  | 'thinking'
  | 'tool'
  | 'writing'
  | 'unread'
  | 'read'
  | 'archived';

export interface SessionIndicator {
  symbol: SessionSymbol;
  /** The state in words, for the tooltip and assistive technology; null for `read`. */
  label: string | null;
  /** Whether the title carries the moving light band (thinking, using a tool, writing). */
  sweep: boolean;
}

type RunActivityInput = Pick<ActiveRunState, 'status' | 'toolCalls' | 'parts'>;

/**
 * Sub-state of a run that is in flight: queued until it starts, using a tool while any
 * tool call is running, writing while the most recent streamed part is reply text, and
 * thinking otherwise.
 */
export function deriveRunActivity(run: RunActivityInput): {
  activity: SessionActivity;
  tool: string | null;
} {
  if (run.status === 'queued') return { activity: 'queued', tool: null };

  for (let i = run.toolCalls.length - 1; i >= 0; i -= 1) {
    if (run.toolCalls[i].status === 'running') {
      return { activity: 'tool', tool: run.toolCalls[i].tool || null };
    }
  }

  const last = run.parts[run.parts.length - 1];
  if (last?.kind === 'text') return { activity: 'writing', tool: null };
  return { activity: 'thinking', tool: null };
}

/**
 * Exhaustive classification of every field on `ActiveRunState` with respect to the sidebar
 * session list (`ListedRun`). Adding a field to `ActiveRunState` fails TypeScript checking
 * here until it is explicitly marked `'listed'` (projected into `ListedRun` and covered in
 * `sessionStatus.test.ts` and `liveSessionList.svelte.test.ts`) or `'ignored'` (not rendered
 * by the session list).
 */
export const ACTIVE_RUN_LIST_FIELDS = {
  // Projected into `ListedRun` (read by `listedRun()` and `deriveRunActivity()`):
  status: 'listed',
  toolCalls: 'listed',
  parts: 'listed',
  pendingApproval: 'listed',
  pendingQuestion: 'listed',
  servedModel: 'listed',
  servedProvider: 'listed',
  updatedAt: 'listed',

  // Ignored by the session list (chat transcript, notices, timing, reconnect, identity):
  runId: 'ignored',
  agentId: 'ignored',
  sessionId: 'ignored',
  sessionKey: 'ignored',
  userText: 'ignored',
  attachments: 'ignored',
  sentText: 'ignored',
  sentImages: 'ignored',
  content: 'ignored',
  interim: 'ignored',
  reasoning: 'ignored',
  queuedApprovals: 'ignored',
  answerUnconfirmed: 'ignored',
  expiredApproval: 'ignored',
  origin: 'ignored',
  noticeKind: 'ignored',
  noticeTitle: 'ignored',
  noticeText: 'ignored',
  joined: 'ignored',
  steers: 'ignored',
  pendingSteer: 'ignored',
  usage: 'ignored',
  requestedModel: 'ignored',
  requestedProvider: 'ignored',
  activeRoute: 'ignored',
  usedRoutes: 'ignored',
  error: 'ignored',
  persisted: 'ignored',
  lastSeq: 'ignored',
  liveSize: 'ignored',
  reconnectAttempts: 'ignored',
  startedAt: 'ignored',
  endedAt: 'ignored',
  timing: 'ignored',
} as const satisfies Record<keyof ActiveRunState, 'listed' | 'ignored'>;

/** `ActiveRunState` fields that affect `ListedRun`; derived directly from `ACTIVE_RUN_LIST_FIELDS`. */
export type ListedActiveRunField = {
  [K in keyof typeof ACTIVE_RUN_LIST_FIELDS]: (typeof ACTIVE_RUN_LIST_FIELDS)[K] extends 'listed'
    ? K
    : never;
}[keyof typeof ACTIVE_RUN_LIST_FIELDS];

/** Narrow view passed to `listedRun`, preventing it from reading any `'ignored'` field. */
export type ListedRunInput = Pick<ActiveRunState, ListedActiveRunField>;

/**
 * All the session list shows of a run. A run changes with every piece of a reply; these few
 * plain values rarely do, so the list reads them and never the run itself.
 */
export interface ListedRun
  extends Readonly<Pick<SessionSummary, 'activity' | 'activityTool' | 'failure' | 'awaiting'>> {
  /** Absent when the run leaves the gateway's status alone. */
  readonly status?: SessionStatus;
  readonly servedModel: string | null;
  readonly servedProvider: string | null;
  /** Last activity of an unfinished run in Unix seconds, 0 once it ended. */
  readonly activeAt: number;
  /** The run's own card shows an approval. */
  readonly approvalOpen: boolean;
}

// `keepUnchanged` compares `ListedRun` values with `===`, so every field must stay a primitive.
type Primitive = string | number | boolean | null | undefined;
type AssertTrue<T extends true> = T;
type _AssertFlatListedRun = AssertTrue<ListedRun[keyof ListedRun] extends Primitive ? true : never>;

type Mutable<T> = { -readonly [K in keyof T]: T[K] };

export function listedRun(run: ListedRunInput): ListedRun {
  const ended = isRunTerminal(run.status);
  const listed: Mutable<ListedRun> = {
    servedModel: run.servedModel,
    servedProvider: run.servedProvider,
    // While a turn streams, the time of last activity follows the stream.
    activeAt: ended ? 0 : Math.floor(run.updatedAt / 1000),
    approvalOpen: Boolean(run.pendingApproval),
  };

  if (run.status === 'waiting_for_approval') {
    listed.status = 'needs_approval';
  } else if (run.pendingQuestion && !ended) {
    // A question of the agent holds the turn the same way an approval does.
    listed.status = 'needs_approval';
    listed.awaiting = 'answer';
  } else if (run.status === 'queued' || run.status === 'running') {
    listed.status = 'running';
    const { activity, tool } = deriveRunActivity(run);
    listed.activity = activity;
    listed.activityTool = tool;
  } else if (run.status === 'failed' || run.status === 'interrupted') {
    listed.status = 'error';
    listed.failure = run.status;
  }
  return listed;
}

/**
 * Lay the state of a live run over a session summary from the gateway. Returns the same
 * object when there is no run, so an unchanged session keeps its identity.
 */
export function overlayRunOnSession(
  session: SessionSummary,
  run: ListedRun | null | undefined,
): SessionSummary {
  if (!run) return session;
  const { servedModel, servedProvider, activeAt, approvalOpen: _, ...shown } = run;
  return {
    ...session,
    ...shown,
    updatedAt: Math.max(session.updatedAt, activeAt),
    model: servedModel ?? session.model,
    provider: servedProvider ?? session.provider,
  };
}

/**
 * `next`, or `previous` when it holds the same values. What reads the result is then not run
 * again for a copy that says nothing new.
 */
export function keepUnchanged<T extends object>(previous: T | undefined, next: T): T {
  if (!previous) return next;
  const keys = Object.keys(next) as (keyof T)[];
  return keys.length === Object.keys(previous).length &&
    keys.every((key) => key in previous && previous[key] === next[key])
    ? previous
    : next;
}

/** A tool identifier as readable words: `read_file` becomes `read file`. */
export function formatToolName(tool: string | null | undefined): string | null {
  const words = (tool ?? '').replace(/[_-]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!words || words.toLowerCase() === 'tool') return null;
  return words;
}

type IndicatorInput = Pick<
  SessionSummary,
  'status' | 'archived' | 'activity' | 'activityTool' | 'failure' | 'unread' | 'awaiting'
>;

/**
 * The one symbol a session shows. When several states apply the first of these wins:
 * waiting for approval, failed, queued, thinking, using a tool, writing, unread, archived,
 * read. A session the gateway reports as running without a live run shows thinking.
 */
export function resolveSessionIndicator(session: IndicatorInput): SessionIndicator {
  if (session.status === 'needs_approval') {
    return {
      symbol: 'approval',
      label: session.awaiting === 'answer' ? 'Waiting for your answer' : 'Waiting for approval',
      sweep: false,
    };
  }
  if (session.status === 'error') {
    return {
      symbol: 'failed',
      label: session.failure === 'interrupted' ? 'Connection lost' : 'Failed',
      sweep: false,
    };
  }
  if (session.status === 'running') {
    switch (session.activity ?? 'thinking') {
      case 'queued':
        return { symbol: 'queued', label: 'Queued', sweep: false };
      case 'tool': {
        const tool = formatToolName(session.activityTool);
        return { symbol: 'tool', label: tool ? `Using ${tool}` : 'Using a tool', sweep: true };
      }
      case 'writing':
        return { symbol: 'writing', label: 'Writing', sweep: true };
      default:
        return { symbol: 'thinking', label: 'Thinking', sweep: true };
    }
  }
  if (session.unread) return { symbol: 'unread', label: 'Unread', sweep: false };
  if (session.archived || session.status === 'archived') {
    return { symbol: 'archived', label: 'Archived', sweep: false };
  }
  return { symbol: 'read', label: null, sweep: false };
}

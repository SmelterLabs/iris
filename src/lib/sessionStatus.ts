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
 * Lay the state of a live run over a session summary from the gateway. Returns the same
 * object when there is no run, so an unchanged session keeps its identity.
 */
export function overlayRunOnSession(
  session: SessionSummary,
  run: ActiveRunState | null | undefined,
): SessionSummary {
  if (!run) return session;

  let status: SessionStatus = session.status;
  const extra: Pick<SessionSummary, 'activity' | 'activityTool' | 'failure' | 'awaiting'> = {};

  if (run.status === 'waiting_for_approval') {
    status = 'needs_approval';
  } else if (run.pendingQuestion && !isRunTerminal(run.status)) {
    // A question of the agent holds the turn the same way an approval does.
    status = 'needs_approval';
    extra.awaiting = 'answer';
  } else if (run.status === 'queued' || run.status === 'running') {
    status = 'running';
    const { activity, tool } = deriveRunActivity(run);
    extra.activity = activity;
    extra.activityTool = tool;
  } else if (run.status === 'failed' || run.status === 'interrupted') {
    status = 'error';
    extra.failure = run.status;
  }

  return {
    ...session,
    ...extra,
    status,
    model: run.servedModel ?? session.model,
    provider: run.servedProvider ?? session.provider,
  };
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

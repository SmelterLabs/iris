/**
 * The background tasks of one chat, for the floating work pane. Started while a component
 * mounts and stopped with it, so the list is known even while the pane is not drawn.
 */
import { untrack } from 'svelte';
import {
  activeTasks,
  reconcileTaskRows,
  TASK_LIST_POLL_MS,
  taskKey,
  type BackgroundTaskApi,
} from './backgroundTasks';
import type { BackgroundTask } from './types';

/** Read live: pass an object with getters, so that each value is followed only where it is read. */
export interface ChatTasksSource {
  agentId: string;
  sessionId: string;
  api: BackgroundTaskApi;
  turnActive: boolean;
  /** Changes when the chat does. Followed between turns only. */
  updatedAt?: number;
}

export interface ChatTasks {
  readonly agentId: string;
  readonly sessionId: string;
  readonly tasks: BackgroundTask[];
  readonly fetchedAtMs: number;
  /** Keys of the tasks the gateway did not confirm in the last read. */
  readonly stale: ReadonlySet<string>;
}

export function watchChatTasks(source: ChatTasksSource): ChatTasks {
  let tasks = $state<BackgroundTask[]>([]);
  let fetchedAtMs = $state(0);
  let stale = $state.raw<ReadonlySet<string>>(new Set<string>());

  // Serialize reads. A turn ending during a slow request still gets a final read.
  let reading = false;
  let queued = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout>;
  let retries = 0;
  async function refresh() {
    const { agentId, sessionId, api } = source;
    if (disposed || !sessionId) return;
    if (reading) {
      queued = true;
      return;
    }
    clearTimeout(timer);
    reading = true;
    let retry = false;
    let supported = true;
    try {
      const list = await api.list(agentId, { sessionId, includeExited: true });
      if (disposed) return;
      supported = list.supported;
      retry = list.sources.some((from) =>
        from.reason === 'connecting' || from.reason === 'gateway_unavailable',
      );
      const merged = reconcileTaskRows(tasks, list);
      stale = merged.stale;
      tasks = merged.tasks;
      fetchedAtMs = Date.now();
    } catch {
      stale = new Set(tasks.map(taskKey));
      retry = true;
    } finally {
      reading = false;
      if (!disposed) {
        retries = retry ? retries + 1 : 0;
        if (queued) {
          queued = false;
          void refresh();
        } else if (
          (source.turnActive && (supported || retry)) ||
          activeTasks(tasks).length > 0 ||
          (retry && retries <= 3)
        ) {
          timer = setTimeout(refresh, TASK_LIST_POLL_MS);
        }
      }
    }
  }

  $effect(() => {
    // Streaming tokens can change updatedAt many times during one turn.
    if (!source.turnActive) void source.updatedAt;
    untrack(() => void refresh());
  });

  $effect(() => {
    window.addEventListener('focus', refresh);
    return () => {
      disposed = true;
      clearTimeout(timer);
      window.removeEventListener('focus', refresh);
    };
  });

  return {
    get agentId() { return source.agentId; },
    get sessionId() { return source.sessionId; },
    get tasks() { return tasks; },
    get fetchedAtMs() { return fetchedAtMs; },
    get stale() { return stale; },
  };
}

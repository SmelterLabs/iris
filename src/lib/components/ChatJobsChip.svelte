<script lang="ts">
  import { untrack } from 'svelte';
  import {
    chatJobStatus,
    formatJobTime,
    jobsForChat,
    lastRunResult,
    nextReadDelay,
    popoverJobs,
    summarizeChatJobs,
    type ChatJobStatus,
  } from '../chatJobs';
  import { listAgentJobs, listenCronChanged, type GatewayPushEvent } from '../ipc';
  import { hasBackendRuntime, listenEvent, onEventsMissed } from '../transport';
  import { portal } from '../menuKeys';
  import { computePopoverPlacement, POPOVER_EDGE_GAP } from '../modelPicker';
  import type { JobRecord } from '../types';

  /**
   * The scheduled jobs the open chat created, as a chip in the chat header.
   *
   * Shown while one of them is scheduled or running, and quietly for a few hours after the last
   * one finished (`ended`). A click opens a popover with every
   * job (name, schedule, next and last run, the last result, paused state) and **Open in
   * Schedules**; editing stays in that view. The jobs are read when the chat opens, when the
   * window gets the focus, when a turn ends, after a job tool call finishes and when a local
   * gateway reports a job change; by itself, once just after the earliest run comes due, then
   * about once a minute while a job runs or is past due (`nextReadDelay`).
   */
  interface Props {
    agentId: string;
    hostId: string;
    sessionId: string;
    /** A turn of the chat is under way. */
    turnActive: boolean;
    /** How many job tool calls of the chat's live turn have finished; a change reads again. */
    jobToolsDone?: number;
    onOpenInCrons?: ((job: JobRecord) => void) | null;
    /** Reads the agent's jobs. Tests replace it. */
    load?: (agentId: string) => Promise<JobRecord[]>;
  }

  let {
    agentId,
    hostId,
    sessionId,
    turnActive,
    jobToolsDone = 0,
    onOpenInCrons = null,
    load = undefined,
  }: Props = $props();

  let jobs = $state<JobRecord[]>([]);
  let nowMs = $state(Date.now());
  const chip = $derived(summarizeChatJobs(jobs, nowMs));
  const listed = $derived(popoverJobs(jobs, nowMs));

  // --- Reading -------------------------------------------------------------------------------

  const MAX_CACHED_AGENTS = 32;
  const jobsByAgent = new Map<string, JobRecord[]>();
  let cacheEpoch = 0;
  function agentCacheKey(hid: string, aid: string): string {
    return `${hid}\0${aid}`;
  }
  function storeAgentJobs(key: string, all: JobRecord[], expectedEpoch: number) {
    if (expectedEpoch !== cacheEpoch) return;
    jobsByAgent.delete(key);
    jobsByAgent.set(key, all);
    if (jobsByAgent.size > MAX_CACHED_AGENTS) {
      const oldest = jobsByAgent.keys().next().value;
      if (oldest !== undefined) jobsByAgent.delete(oldest);
    }
  }
  function evictHostJobs(targetHostId?: string) {
    cacheEpoch += 1;
    if (!targetHostId) {
      jobsByAgent.clear();
      return;
    }
    const prefix = `${targetHostId}\0`;
    for (const key of [...jobsByAgent.keys()]) {
      if (key.startsWith(prefix)) jobsByAgent.delete(key);
    }
  }

  let reading = false;
  let queued = false;
  let queuedForce = false;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  /** Bumped when the chat changes, so a read for the previous chat is dropped. */
  let generation = 0;

  async function refresh(force = false) {
    if (disposed || !sessionId) return;
    const chat = { hostId, agentId, id: sessionId };
    const cacheKey = agentCacheKey(chat.hostId, chat.agentId);
    if (!force) {
      const cached = jobsByAgent.get(cacheKey);
      if (cached !== undefined) {
        clearTimeout(timer);
        nowMs = Date.now();
        jobs = jobsForChat(cached, chat);
        const delay = nextReadDelay(jobs, nowMs);
        if (delay !== null) timer = setTimeout(() => void refresh(true), delay);
        return;
      }
    }
    if (reading) {
      queued = true;
      queuedForce = queuedForce || force;
      return;
    }
    clearTimeout(timer);
    reading = true;
    const mine = generation;
    const fetchEpoch = cacheEpoch;
    try {
      const all = await (load ?? listAgentJobs)(chat.agentId);
      if (disposed) return;
      storeAgentJobs(cacheKey, all, fetchEpoch);
      if (mine === generation) {
        jobs = jobsForChat(all, chat);
      } else if (hostId === chat.hostId && agentId === chat.agentId && sessionId) {
        jobs = jobsForChat(all, { agentId, id: sessionId });
      }
    } catch {
      // Keep what was shown: a host that cannot list jobs right now is not a chat without them.
    } finally {
      reading = false;
      nowMs = Date.now();
      if (!disposed) {
        if (queued) {
          const nextForce = queuedForce;
          queued = false;
          queuedForce = false;
          void refresh(nextForce);
        } else {
          const delay = nextReadDelay(jobs, nowMs);
          if (delay !== null) timer = setTimeout(() => void refresh(true), delay);
        }
      }
    }
  }

  // Switching chats on the same agent filters the cached agent job list; switching agents fetches.
  $effect(() => {
    void hostId;
    void agentId;
    void sessionId;
    untrack(() => {
      generation += 1;
      clearTimeout(timer);
      jobs = [];
      open = false;
      void refresh(false);
    });
  });

  // The end of a turn, and each finished job tool call, can have changed the chat's jobs.
  let wasActive = untrack(() => turnActive);
  $effect(() => {
    const active = turnActive;
    untrack(() => {
      if (wasActive && !active) void refresh(true);
      wasActive = active;
    });
  });
  let lastToolsDone = untrack(() => jobToolsDone);
  $effect(() => {
    const done = jobToolsDone;
    untrack(() => {
      if (done !== lastToolsDone) {
        lastToolsDone = done;
        void refresh(true);
      }
    });
  });

  $effect(() => {
    const onFocus = () => void refresh(true);
    window.addEventListener('focus', onFocus);
    const stopMissed = onEventsMissed(() => {
      evictHostJobs();
      void refresh(true);
    });
    const unlisteners: Array<() => void> = [];
    let pushTimer: ReturnType<typeof setTimeout> | undefined;
    const register = (promise: Promise<unknown>) => {
      void promise
        .then((fn) => {
          if (typeof fn !== 'function') return;
          if (disposed) (fn as () => void)();
          else unlisteners.push(fn as () => void);
        })
        .catch(() => {
          // Without push events the chip still reads on focus, turn end and job tool calls.
        });
    };
    register(
      Promise.resolve().then(() =>
        listenCronChanged((event) => {
          evictHostJobs(event.hostId);
          if (event.hostId !== untrack(() => hostId)) return;
          clearTimeout(pushTimer);
          pushTimer = setTimeout(() => void refresh(true), 250);
        }),
      ),
    );
    if (hasBackendRuntime()) {
      register(
        listenEvent<GatewayPushEvent>('iris://host-link-ready', ({ payload }) => {
          evictHostJobs(payload?.hostId);
          if (!payload?.hostId || payload.hostId === untrack(() => hostId)) {
            void refresh(true);
          }
        }),
      );
      register(
        listenEvent('iris://config-changed', () => {
          evictHostJobs();
          void refresh(true);
        }),
      );
    }
    return () => {
      disposed = true;
      clearTimeout(timer);
      clearTimeout(pushTimer);
      window.removeEventListener('focus', onFocus);
      stopMissed();
      for (const stop of unlisteners) stop();
    };
  });

  // --- Popover -------------------------------------------------------------------------------

  const PANEL_WIDTH = 336;
  const panelId = $props.id();
  let buttonEl = $state<HTMLButtonElement | null>(null);
  let panelEl = $state<HTMLDivElement | null>(null);
  let open = $state(false);
  let place = $state({ right: POPOVER_EDGE_GAP, top: 0 as number | null, bottom: null as number | null, width: PANEL_WIDTH, maxHeight: 360 });

  // The chip goes away with the last active job; so does its popover.
  $effect(() => {
    if (chip.kind === 'none' && open) open = false;
  });

  function reposition() {
    const rect = buttonEl?.getBoundingClientRect() ?? null;
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const vertical = computePopoverPlacement(rect, viewport, 'below');
    const width = Math.min(PANEL_WIDTH, viewport.width - POPOVER_EDGE_GAP * 2);
    const right = Math.max(
      POPOVER_EDGE_GAP,
      Math.min(viewport.width - (rect?.right ?? viewport.width), viewport.width - width - POPOVER_EDGE_GAP),
    );
    place = { right, top: vertical.top, bottom: vertical.bottom, width, maxHeight: vertical.maxHeight };
  }

  $effect(() => {
    if (!open) return;
    untrack(reposition);
    nowMs = Date.now();
    const onScroll = (event: Event) => {
      if (!panelEl?.contains(event.target as Node | null)) reposition();
    };
    const onKeydown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      open = false;
      buttonEl?.focus();
    };
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target instanceof Node ? event.target : null;
      if (target && (buttonEl?.contains(target) || panelEl?.contains(target))) return;
      open = false;
    };
    window.addEventListener('resize', reposition);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('keydown', onKeydown, true);
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => {
      window.removeEventListener('resize', reposition);
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('keydown', onKeydown, true);
      document.removeEventListener('pointerdown', onPointerDown, true);
    };
  });

  const STATUS_LABEL: Record<ChatJobStatus, string> = {
    running: 'Running',
    scheduled: 'Scheduled',
    paused: 'Paused',
    ended: 'Ended',
  };
  const STATUS_TINT: Record<ChatJobStatus, string> = {
    running: 'iris-tint-accent',
    scheduled: 'iris-tint-ok',
    paused: 'iris-tint-warn',
    ended: 'iris-pill iris-muted',
  };

  function openInCrons(job: JobRecord) {
    open = false;
    onOpenInCrons?.(job);
  }
</script>

{#if chip.kind !== 'none'}
  <button
    bind:this={buttonEl}
    type="button"
    class="chat-jobs-chip iris-tap inline-flex compact:h-[36px] compact:min-w-[36px] compact:justify-center shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2 py-0.5 text-scaled-[10.5px] font-medium {chip.kind === 'running'
      ? 'iris-tint-accent'
      : chip.kind === 'error' || (chip.kind === 'ended' && chip.failed > 0)
        ? 'iris-tint-err'
        : chip.kind === 'ended'
          ? 'iris-pill iris-muted'
          : 'iris-pill iris-text'}"
    data-chat-jobs-chip
    data-kind={chip.kind}
    aria-label={chip.description}
    title={chip.description}
    aria-expanded={open}
    aria-controls={open ? panelId : undefined}
    onclick={() => (open = !open)}
  >
    {#if chip.kind === 'running'}
      <span class="h-1.5 w-1.5 animate-pulse rounded-full iris-dot-accent" aria-hidden="true"></span>
    {:else if chip.kind === 'ended'}
      <span aria-hidden="true">{chip.failed > 0 ? '✕' : '✓'}</span>
    {:else}
      <span aria-hidden="true">🕐</span>
    {/if}
    <span class="compact:hidden" data-chip-label>{chip.label}</span>
    <span class="hidden compact:inline" aria-hidden="true">{chip.kind === 'ended' ? chip.short.replace(/\D+/g, '') : chip.running + chip.scheduled || chip.failed}</span>
  </button>
{/if}

{#if open && chip.kind !== 'none'}
  <div
    bind:this={panelEl}
    id={panelId}
    use:portal
    role="dialog"
    aria-label="Scheduled jobs from this chat"
    data-chat-jobs-popover
    class="iris-float fixed z-[60] text-xs iris-text"
    style="right: {place.right}px; {place.top === null
      ? `bottom: ${place.bottom}px`
      : `top: ${place.top}px`}; width: {place.width}px;"
  >
    <div class="overflow-y-auto px-3 py-2.5" style="max-height: {place.maxHeight}px;">
      <p class="text-[11px] iris-dim">Scheduled jobs from this chat</p>
      <ul class="mt-1.5 space-y-2">
        {#each listed as job (job.id)}
          {@const status = chatJobStatus(job)}
          {@const result = lastRunResult(job)}
          {@const next = formatJobTime(job.nextRunAt, nowMs)}
          {@const last = formatJobTime(job.lastRunAt, nowMs)}
          <li class="chat-jobs-row rounded-lg px-2 py-1.5" data-chat-job={job.id} data-status={status}>
            <div class="flex items-center gap-1.5">
              <span class="shrink-0 rounded-full px-1.5 py-px text-[10px] font-medium {STATUS_TINT[status]}">
                {STATUS_LABEL[status]}
              </span>
              <span class="min-w-0 truncate font-semibold iris-ink" title={job.name ?? job.id}>{job.name || job.id}</span>
            </div>
            {#if job.scheduleDisplay}
              <p class="mt-0.5 truncate font-mono text-[10.5px] iris-muted" title={job.scheduleDisplay}>{job.scheduleDisplay}</p>
            {/if}
            <dl class="chat-jobs-times mt-1 text-[11px]">
              {#if status !== 'ended'}
                <dt class="iris-dim">Next</dt>
                <dd class="iris-text">{status === 'paused' ? '—' : (next ?? '—')}</dd>
              {/if}
              <dt class="iris-dim">Last</dt>
              <dd class="iris-text">
                {last ?? 'not run yet'}
                {#if result}
                  · <span style="color: var({result.ok ? '--ok-ink' : '--err-ink'});" data-last-result={result.ok ? 'ok' : 'error'}>{result.text}</span>
                {/if}
              </dd>
            </dl>
            {#if status === 'paused' && job.pausedReason}
              <p class="mt-0.5 text-[11px]" style="color: var(--warn-ink);">Paused: {job.pausedReason}</p>
            {/if}
            {#if onOpenInCrons}
              <button
                type="button"
                class="iris-wash-hover iris-focus-ring mt-1 inline-flex items-center gap-1 rounded-md px-1.5 py-0.5 text-[11px] font-medium iris-accent-ink"
                data-open-in-crons
                onclick={() => openInCrons(job)}
              >
                Open in Schedules <span aria-hidden="true">→</span>
              </button>
            {/if}
          </li>
        {/each}
      </ul>
    </div>
  </div>
{/if}

<style>
  .chat-jobs-chip {
    cursor: pointer;
  }

  .chat-jobs-chip:focus-visible {
    outline: 2px solid var(--glass-input-focus);
    outline-offset: 1px;
  }

  .chat-jobs-row {
    background: var(--glass-wash);
  }

  .chat-jobs-times {
    display: grid;
    grid-template-columns: auto 1fr;
    gap: 0.0625rem 0.625rem;
  }

  .chat-jobs-times dd {
    min-width: 0;
    overflow-wrap: anywhere;
  }
</style>

<script lang="ts">
  import { viewport } from '../compactViewport.svelte';
  import { tick, untrack } from 'svelte';
  import {
  continueSubagent,
  getSubagentTail,
  getSubagentTranscript,
  steerSubagent,
  stopSubagent,
} from '../ipc';
  import { modelTint, modelTintStyle } from '../modelTint';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import { subagentInspection } from '../subagentInspection.svelte';
  import {
    isSubagentActive,
    type SessionSubagentRoster,
    type SubagentApi,
    type SubagentState,
    type SubagentTailResponse,
  } from '../subagents';
  import {
    buildSubagentStream,
    groupSubagentSteps,
    isNearStreamEnd,
    mergeTranscriptPages,
    transcriptRowsLeftBehind,
    type SubagentStreamStep,
  } from '../subagentStream';
  import {
    formatSubagentActivityLine,
    formatSubagentDuration,
    isApprovalBlockedSummary,
    subagentDisplayState,
    subagentModelName,
    subagentStatusLabel,
    subagentTaskTitle,
  } from '../subagentView';
  import { formatDuration } from '../transcript';
  import type { PersistedMessage } from '../types';
  import type { PreviewSubject } from './AttachmentPreviewDialog.svelte';
  import ModelLogo from './ModelLogo.svelte';
  import ReplyMarkdown from './ReplyMarkdown.svelte';
  import ToolStepDetail from './ToolStepDetail.svelte';

  /**
   * Worker detail occupies the upper section of the Agents tab.
   * From the top: the model's logo (orbiting while the worker runs), its name, how it stands
   * and for how long, and close; the task it was given; its reasoning; its tool calls in
   * order, each opening to its arguments and result, the older finished ones folded into one
   * line; and its returned output, or what it is doing while it runs. While the worker runs
   * a footer offers Steer and Stop.
   *
   * The stream of a running worker follows its end: new steps, log lines and the answer are
   * scrolled into view as they arrive, until the reader scrolls up to look at something.
   * Scrolling back to the end, or **Jump to latest**, follows again.
   *
   * The worker's transcript is read only while the pane shows that worker, again when the
   * worker reports progress (never more often than `REFRESH_GAP_MS`), and not after the pane
   * closes. Each read is the newest page of the transcript; older pages are read only when
   * asked for. A read that fails keeps what was shown and is tried again on the next report,
   * so a gateway that restarts is picked up without anything being reopened.
   *
   * Mount it in the positioned element it stands in (the chat stage), once per chat.
   */
  interface Props {
    roster: SessionSubagentRoster | null;
    agentId: string;
    sessionId: string;
    cwd?: string | null;
    onRefresh?: () => void;
    /** Open a picture of the returned output in the host's preview. */
    onPreview?: (subject: PreviewSubject) => void;
    /** Opens a file referenced by an expanded tool step in the Artifacts viewer. */
    onOpenFile?: ((path: string) => void) | null;
    /** Opens the Changes tab on this chat's changes (revealing `path`). */
    onSeeInChanges?: ((path: string) => void) | null;
    /** True when `path` is listed in this chat's changes. */
    isFileInChanges?: ((path: string) => boolean) | null;
    /** Injectable backend client for tests. */
    api?: SubagentApi;
  }

  // Called through, not captured: nothing of the backend is touched until a pane opens.
  const defaultApi: SubagentApi = {
    getTail: (...args) => getSubagentTail(...args),
    getTranscript: (...args) => getSubagentTranscript(...args),
    steer: (...args) => steerSubagent(...args),
    continue: (...args) => continueSubagent(...args),
    stop: (...args) => stopSubagent(...args),
  };

  let {
    roster,
    agentId,
    sessionId,
    cwd = null,
    onRefresh,
    onPreview = () => {},
    onOpenFile = null,
    onSeeInChanges = null,
    isFileInChanges = null,
    api = defaultApi,
  }: Props = $props();

  /** The least time between two reads of a worker's transcript. */
  const REFRESH_GAP_MS = 2500;
  const TRANSCRIPT_LIMIT = 200;
  /** A task longer than this is cut to a few lines until it is opened. */
  const LONG_TASK_CHARS = 280;

  const uid = $props.id();

  const items = $derived(roster?.items ?? []);
  const supported = $derived(roster ? roster.supported : false);

  const inspected = $derived.by((): SubagentState | null => {
    const id = subagentInspection.inspectedId;
    return id ? (items.find((item) => item.subagentId === id) ?? null) : null;
  });
  const open = $derived(inspected !== null);

  const worker = $derived(inspected);

  // Everything read or typed for one worker.
  /** The newest page of the transcript, as last read. */
  let latestPage = $state<PersistedMessage[] | null>(null);
  /** Pages read back from it on request, oldest first. */
  let olderPages = $state<PersistedMessage[]>([]);
  /** Where the rows before the ones held start; null once the task itself is held. */
  let olderCursor = $state<string | null>(null);
  let loadingOlder = $state(false);
  let olderError = $state<string | null>(null);
  const messages = $derived(latestPage ? mergeTranscriptPages(olderPages, latestPage) : null);
  let transcriptMissing = $state(false);
  let loadError = $state<string | null>(null);
  let loading = $state(false);
  let tail = $state<SubagentTailResponse | null>(null);
  let tailOpen = $state(false);
  let tailError = $state<string | null>(null);
  let expanded = $state<Record<string, boolean>>({});
  /** Which turn's line of folded older steps is open, keyed by turn id. */
  let foldOpen = $state<Record<string, boolean>>({});
  let taskOpen = $state(false);
  /** Shared draft text for Steer (live) and Reply (finished), preserved across transitions. */
  let steerText = $state('');
  let steering = $state(false);
  let replying = $state(false);
  let stopping = $state(false);
  /** The gateway's answer to the last Steer, Reply, or Stop; one at a time, the newest. */
  type FootNotice = { tone: 'ok' | 'warn' | 'err'; text: string };
  let footNotice = $state<FootNotice | null>(null);
  /**
   * Tells a Steer, Reply, or Stop still in flight that the pane has moved on: to another
   * worker, or shut and open again on the same one.
   */
  let actionEpoch = 0;
  /** Counts the Steers, Replies, and Stops asked for: only the answer to the newest becomes the notice. */
  let noticeTurn = 0;

  // The end of the stream is followed until the reader scrolls away from it.
  let scrollEl = $state<HTMLDivElement | null>(null);
  let flowEl = $state<HTMLDivElement | null>(null);
  let following = $state(true);
  /** The worker ran while the pane showed it, so there has been something to follow. */
  let sawLive = $state(false);
  let hadOutput = false;

  // Reads in flight belong to one opening of one worker; `generation` tells them apart.
  let generation = 0;
  let inFlight = false;
  let stale = false;
  let lastLoadAt = 0;
  let lastSignature = '';
  let lastStamp = 0;
  let timer: ReturnType<typeof setTimeout> | null = null;

  function cancelReads() {
    generation += 1;
    inFlight = false;
    stale = false;
    lastLoadAt = 0;
    lastSignature = '';
    lastStamp = 0;
    if (timer) clearTimeout(timer);
    timer = null;
    loading = false;
  }

  // A different worker starts clean. Declared before the reader below, so a swap never
  // reads for the worker it left.
  let dataFor: string | null = null;
  $effect(() => {
    const id = inspected?.subagentId ?? null;
    if (!id || id === dataFor) return;
    dataFor = id;
    cancelReads();
    latestPage = null;
    olderPages = [];
    olderCursor = null;
    loadingOlder = false;
    olderError = null;
    transcriptMissing = false;
    loadError = null;
    tail = null;
    tailOpen = false;
    tailError = null;
    expanded = {};
    foldOpen = {};
    taskOpen = false;
    steerText = '';
    footNotice = null;
    dropActions();
  });

  /** Whatever Steer, Reply, or Stop is in flight no longer has a say in what the pane shows. */
  function dropActions() {
    actionEpoch += 1;
    steering = false;
    replying = false;
    stopping = false;
  }

  const openId = $derived(open && supported ? (inspected?.subagentId ?? null) : null);

  // Closing the pane, or leaving the chat, ends the reads and lets go of a Steer or Stop in
  // flight, so neither is still "sending" when the pane opens on the same worker again.
  $effect(() => {
    if (!openId) return;
    return () => {
      cancelReads();
      loadingOlder = false;
      dropActions();
    };
  });

  // Each opening starts at the end of a running worker's stream, and at the top of a
  // finished one's.
  const inspectedId = $derived(inspected?.subagentId ?? null);
  $effect(() => {
    // Only the worker and the opening are watched, not every report of the roster.
    if (!open || !inspectedId) return;
    untrack(() => {
      const running = inspected ? isSubagentActive(inspected.status) : false;
      following = running;
      sawLive = running;
      hadOutput = false;
      if (scrollEl && !running) scrollEl.scrollTop = 0;
    });
  });

  async function load() {
    const id = untrack(() => openId);
    if (!id) return;
    const mine = generation;
    inFlight = true;
    lastLoadAt = Date.now();
    loading = true;
    try {
      const res = await api.getTranscript(agentId, sessionId, id, TRANSCRIPT_LIMIT, null);
      if (mine !== generation) return;
      transcriptMissing = !res.available;
      if (res.available) {
        // The run moved on by more than a page since the last read: the older pages no
        // longer join up with the newest one, and are let go rather than shown with a gap.
        //
        // Otherwise the newest page slid forward over the one held: the rows that fell off
        // its front are kept with the older pages, or they would sit between the two with no
        // cursor left to read them. A read of an earlier page that is still on its way
        // counts as holding it, since its cursor belongs to the page being replaced.
        const holdsOlder = olderPages.length > 0 || loadingOlder;
        const leftBehind = holdsOlder && latestPage ? transcriptRowsLeftBehind(latestPage, res.messages) : null;
        if (leftBehind) {
          if (leftBehind.length > 0) olderPages = [...olderPages, ...leftBehind];
        } else {
          olderPages = [];
          olderCursor = res.nextCursor;
        }
        latestPage = res.messages;
      }
      loadError = null;
    } catch (err) {
      if (mine !== generation) return;
      loadError = err instanceof Error ? err.message : String(err);
    }
    if (untrack(() => tailOpen && liveWorker)) await loadTail(mine);
    if (mine !== generation) return;
    inFlight = false;
    loading = false;
    if (stale) {
      stale = false;
      requestLoad();
    }
  }

  async function loadTail(mine = generation) {
    const id = untrack(() => openId);
    if (!id) return;
    try {
      const res = await api.getTail(agentId, sessionId, id);
      if (mine !== generation) return;
      tail = res;
      tailError = null;
    } catch (err) {
      if (mine !== generation) return;
      tailError = err instanceof Error ? err.message : String(err);
    }
  }

  /** Read the page before the oldest rows held, and keep the reader where they were. */
  async function loadOlder() {
    const id = untrack(() => openId);
    const cursor = olderCursor;
    if (!id || !cursor || loadingOlder) return;
    const mine = generation;
    loadingOlder = true;
    olderError = null;
    try {
      const res = await api.getTranscript(agentId, sessionId, id, TRANSCRIPT_LIMIT, cursor);
      if (mine !== generation) return;
      // The newest page was replaced by one that does not continue it: this page no longer
      // joins up with what is shown.
      if (olderCursor !== cursor) {
        loadingOlder = false;
        return;
      }
      const before = scrollEl ? scrollEl.scrollHeight - scrollEl.scrollTop : 0;
      olderPages = mergeTranscriptPages(res.messages, olderPages);
      olderCursor = res.nextCursor;
      loadingOlder = false;
      // What was being read stays put while the earlier steps are added above it.
      if (!following) {
        await tick();
        if (scrollEl && mine === generation) scrollEl.scrollTop = scrollEl.scrollHeight - before;
      }
    } catch (err) {
      if (mine !== generation) return;
      olderError = err instanceof Error ? err.message : String(err);
      loadingOlder = false;
    }
  }

  function requestLoad() {
    if (inFlight) {
      stale = true;
      return;
    }
    const wait = lastLoadAt + REFRESH_GAP_MS - Date.now();
    if (wait <= 0) {
      void load();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void load();
      }, wait);
    }
  }

  /** Retry was clicked: read now, without waiting out the gap between reads. */
  function retryLoad() {
    if (inFlight) {
      stale = true;
      return;
    }
    if (timer) clearTimeout(timer);
    timer = null;
    void load();
  }

  // Read when the pane opens on a worker, when the worker moves on (a step, a change of
  // status), and on any later report while it still runs or the last read fell short.
  $effect(() => {
    const id = openId;
    const current = inspected;
    if (!id || !current) return;
    const signature = `${id}|${current.status}|${current.toolCount}`;
    const stamp = current.updatedAt;
    untrack(() => {
      const moved = signature !== lastSignature;
      const reported = stamp !== lastStamp;
      lastSignature = signature;
      lastStamp = stamp;
      if (moved || (reported && (isSubagentActive(current.status) || loadError || transcriptMissing))) {
        requestLoad();
      }
    });
  });

  const look = $derived(worker ? subagentDisplayState(worker) : 'returned');
  const liveWorker = $derived(worker ? isSubagentActive(worker.status) : false);
  const headerModel = $derived(worker ? subagentModelName(worker) : '');
  const headerTask = $derived(worker ? subagentTaskTitle(worker) : null);
  const view = $derived(
    worker ? buildSubagentStream(worker, messages, { complete: olderCursor === null }) : null,
  );
  /** A step the reader has opened is not folded away under them. */
  const pinnedSteps = $derived(new Set(Object.keys(expanded).filter((id) => expanded[id])));
  const turnEntries = $derived.by(() => {
    const turns = view?.turns ?? [];
    return turns.map((turn, index) => ({
      turn,
      index,
      isFirst: index === 0,
      isLast: index === turns.length - 1,
      groups: groupSubagentSteps(turn.steps, pinnedSteps),
    }));
  });
  const liveLine = $derived(worker && liveWorker ? formatSubagentActivityLine(worker) : '');
  const blocked = $derived(worker ? isApprovalBlockedSummary(worker.summary) : false);
  const statusLine = $derived.by(() => {
    if (!worker) return '';
    const label = blocked ? 'Needs approval' : subagentStatusLabel(worker.status);
    return `${label} · ${formatSubagentDuration(worker, secondTick.now)}`;
  });
  const longTask = $derived((view?.task.length ?? 0) > LONG_TASK_CHARS);

  // The clock runs only while a running worker's timer is on screen.
  $effect(() => {
    if (open && liveWorker) return holdSecondTick();
  });

  let backButton = $state<HTMLButtonElement>();
  $effect(() => {
    if (inspectedId) backButton?.focus({ preventScroll: true });
  });

  function close() {
    subagentInspection.clear();
  }

  // A request made from a right-click menu (a pill, a row) is carried out once its worker
  // is the one shown: Stop is asked for, or the cursor is put in the steer/reply field.
  let steerInput = $state<HTMLInputElement | null>(null);
  $effect(() => {
    const id = openId;
    const pending = subagentInspection.command;
    if (!id || !pending || pending.subagentId !== id) return;
    untrack(() => {
      const kind = subagentInspection.takeCommand(id);
      if (kind === 'stop') void handleStop();
      else if (kind === 'steer' || kind === 'reply') void tick().then(() => steerInput?.focus());
    });
  });

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && open && !event.defaultPrevented) {
      event.stopPropagation();
      close();
    }
  }

  // --- Following the end of the stream ---

  function scrollToEnd() {
    if (scrollEl) scrollEl.scrollTop = scrollEl.scrollHeight;
  }

  /** The reader's own scrolling decides: at the end is following, anywhere else is not. */
  function syncFollow() {
    if (scrollEl && open) following = isNearStreamEnd(scrollEl);
  }

  function jumpToLatest() {
    following = true;
    scrollToEnd();
  }

  let prevLiveWorker = false;
  $effect(() => {
    const isLive = open && liveWorker;
    if (isLive) sawLive = true;
    untrack(() => {
      if (prevLiveWorker && !isLive && footNotice?.tone === 'ok') {
        footNotice = null;
      }
      prevLiveWorker = isLive;
    });
  });

  // Whatever arrives is scrolled into view while the end is followed. The answer is the one
  // exception: it is shown from its first line, and there is nothing after it to follow.
  $effect(() => {
    void view;
    void liveLine;
    void tail?.text;
    void tailError;
    void loadError;
    void footNotice;
    const answered = Boolean(view?.output);
    if (!open || !scrollEl) return;
    untrack(() => {
      const arrived = answered && !hadOutput && sawLive;
      hadOutput = answered;
      if (!following) return;
      const heads = arrived ? scrollEl?.querySelectorAll<HTMLElement>('[data-stream-output-head]') : null;
      const head = heads && heads.length > 0 ? heads[heads.length - 1] : null;
      if (scrollEl && head) {
        const top = head.getBoundingClientRect().top - scrollEl.getBoundingClientRect().top;
        scrollEl.scrollTop += top - 8;
        following = false;
        sawLive = false;
      } else {
        scrollToEnd();
      }
    });
  });

  // Text that takes its height later (a picture, highlighted code) is followed too.
  $effect(() => {
    const el = flowEl;
    if (!el || !open || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      if (following) scrollToEnd();
    });
    observer.observe(el);
    return () => observer.disconnect();
  });

  /** Opening or closing something moves the end away from the reader, or back to them. */
  function afterReaderToggle() {
    void tick().then(syncFollow);
  }

  const isStepOpen = (step: SubagentStreamStep) =>
    expanded[step.id] ?? (step.liveId ? Boolean(expanded[step.liveId]) : false);

  function toggleStep(step: SubagentStreamStep) {
    const next = { ...expanded, [step.id]: !isStepOpen(step) };
    // The stored step has taken over from the live one it was first seen as.
    if (step.liveId) delete next[step.liveId];
    expanded = next;
    afterReaderToggle();
  }

  function toggleFold(turnId: string) {
    foldOpen = { ...foldOpen, [turnId]: !foldOpen[turnId] };
    afterReaderToggle();
  }

  function toggleTask() {
    taskOpen = !taskOpen;
    afterReaderToggle();
  }

  function toggleTail() {
    tailOpen = !tailOpen;
    if (tailOpen) void loadTail();
  }

  async function handleSteer() {
    const current = inspected;
    const text = steerText.trim();
    // A worker that is being stopped is not steered.
    if (!current || !text || steering || replying || stopping || !supported || !current.acceptingSteer) return;
    const epoch = actionEpoch;
    const turn = (noticeTurn += 1);
    steering = true;
    footNotice = null;
    let notice: FootNotice;
    let sent = false;
    try {
      const res = await api.steer(agentId, sessionId, current.subagentId, text);
      sent = res.status === 'queued';
      if (sent) {
        notice = { tone: 'ok', text: 'Sent. The sub-agent reads it on its next step.' };
      } else if (res.status === 'rejected') {
        const finishedNow = !inspected || !isSubagentActive(inspected.status);
        notice = {
          tone: 'warn',
          text: finishedNow
            ? 'Not sent: the sub-agent finished first. Press Reply to send it as a follow-up.'
            : 'Not sent: the sub-agent is no longer taking steering.',
        };
      } else {
        notice = { tone: 'warn', text: `The gateway answered: ${res.status}` };
      }
    } catch (err) {
      notice = { tone: 'err', text: err instanceof Error ? err.message : String(err) };
    }
    // The answer belongs to the opening of the worker it was asked in, not to a later one.
    if (epoch !== actionEpoch) return;
    steering = false;
    if (sent) steerText = '';
    // A Stop or Reply asked for since has the notice: its answer is not replaced by this one.
    if (turn === noticeTurn) footNotice = notice;
  }

  async function handleReply() {
    const current = inspected;
    const text = steerText.trim();
    if (!current || !text || replying || steering || stopping || !supported || isSubagentActive(current.status)) {
      return;
    }
    const epoch = actionEpoch;
    const turn = (noticeTurn += 1);
    replying = true;
    footNotice = null;
    let notice: FootNotice;
    let dispatched = false;
    try {
      const res = await api.continue(agentId, sessionId, current.subagentId, text);
      if (res.status === 'dispatched') {
        dispatched = true;
        notice = { tone: 'ok', text: 'Reply sent. Continuing sub-agent…' };
      } else if (res.status === 'unsupported') {
        notice = {
          tone: 'warn',
          text: res.reason?.trim() || 'This gateway does not support replying to finished sub-agents.',
        };
      } else if (res.status === 'rejected') {
        notice = {
          tone: 'warn',
          text: res.reason?.trim() || 'Could not continue this sub-agent.',
        };
      } else {
        notice = { tone: 'warn', text: res.reason?.trim() || `The gateway answered: ${res.status}` };
      }
    } catch (err) {
      notice = { tone: 'err', text: err instanceof Error ? err.message : String(err) };
    }
    if (epoch !== actionEpoch) return;
    replying = false;
    if (dispatched) {
      steerText = '';
      following = true;
      sawLive = true;
    }
    if (turn === noticeTurn) footNotice = notice;
    if (dispatched) {
      onRefresh?.();
      requestLoad();
    }
  }

  async function handleStop() {
    const current = inspected;
    if (!current || stopping || !supported) return;
    const epoch = actionEpoch;
    const turn = (noticeTurn += 1);
    stopping = true;
    footNotice = null;
    let notice: FootNotice;
    let asked = false;
    try {
      const res = await api.stop(agentId, sessionId, current.subagentId);
      asked = true;
      notice = {
        tone: 'warn',
        text: res.found ? 'Stop requested. The sub-agent is winding down.' : 'The sub-agent had already finished.',
      };
    } catch (err) {
      notice = { tone: 'err', text: err instanceof Error ? err.message : String(err) };
    }
    if (epoch !== actionEpoch) return;
    stopping = false;
    if (turn === noticeTurn) footNotice = notice;
    // Only for the worker still shown: the roster is read again to see it wind down.
    if (asked) onRefresh?.();
  }
</script>

{#snippet stepRow(step: SubagentStreamStep)}
            {@const isOpen = isStepOpen(step)}
            {@const bodyId = `stream-step-${uid}-${step.id}`}
            <div class="iris-stream-step" data-stream-step data-step-state={step.state} data-step-open={isOpen ? '' : undefined}>
              <button
                type="button"
                class="iris-stream-step-row iris-focus-ring text-scaled-[11.5px]"
                aria-expanded={isOpen}
                aria-controls={bodyId}
                title={step.summary}
                data-stream-step-toggle
                onclick={() => toggleStep(step)}
              >
                {#if step.state === 'running'}
                  <span class="iris-stream-spin" role="img" data-step-spinner data-step-motion aria-label="Running"></span>
                {:else if step.state === 'error'}
                  <span class="iris-stream-mark iris-stream-mark-err" role="img" aria-label="Failed">!</span>
                {:else if step.state === 'done'}
                  <svg class="iris-stream-mark iris-stream-mark-ok" viewBox="0 0 12 12" width="11" height="11" role="img" aria-label="Done" data-step-check>
                    <path d="M2.2 6.4l2.5 2.5 5-5.6" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
                  </svg>
                {:else}
                  <span class="iris-stream-mark" role="img" aria-label="No result recorded">–</span>
                {/if}
                <span class="iris-stream-step-name text-scaled-[11px]">{step.name}</span>
                <span class="iris-stream-step-arg">{step.summary}</span>
                <span class="iris-stream-step-time text-scaled-[10.5px]" data-step-duration>
                  {step.state === 'running'
                    ? 'now'
                    : step.durationSec !== null
                      ? formatDuration(step.durationSec)
                      : ''}
                </span>
              </button>
              {#if isOpen}
                {@const emptyHint =
                  step.state === 'running'
                    ? 'The output appears when this step finishes.'
                    : transcriptMissing || !supported
                      ? 'The gateway kept no output for this step.'
                      : loading && !messages
                        ? 'Reading the output…'
                        : liveWorker && step.state === 'done'
                          ? 'The output appears with the next read of the transcript.'
                          : 'No output was recorded for this step.'}
                <div id={bodyId} class="iris-stream-step-out text-scaled-[11px]" data-stream-step-detail>
                  <ToolStepDetail
                    name={step.name}
                    args={step.args}
                    result={step.result}
                    state={step.state}
                    summary={step.summary}
                    {emptyHint}
                    compact
                    {onOpenFile}
                    {onSeeInChanges}
                    {isFileInChanges}
                  />
                </div>
              {/if}
            </div>
{/snippet}

{#if items.length > 0}
  <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
  <section
    class="iris-stream-pane"
    style="{worker
      ? modelTintStyle(modelTint(worker.model, { provider: worker.provider }))
      : ''}"
    aria-label={worker
      ? `Sub-agent stream: ${headerModel}${headerTask ? `: ${headerTask}` : ''}`
      : 'Sub-agent stream'}
    inert={!open}
    data-stream-pane
    data-open={open ? 'true' : 'false'}
    data-stream-worker={worker?.subagentId ?? ''}
    onkeydown={handleKeydown}
  >
    {#if worker && view}
      <header class="iris-stream-head">
        <ModelLogo
          model={worker.model}
          provider={worker.provider}
          size={26}
          working={look === 'working'}
          decorative
        />
        <div class="iris-stream-who">
          {#if headerTask}
            <div class="iris-stream-name text-scaled-[13.5px]" data-stream-task-title title={headerTask}>
              {headerTask}
            </div>
          {:else}
            <div class="iris-stream-name text-scaled-[13.5px]" data-stream-model>{headerModel}</div>
          {/if}
          <div class="iris-stream-status text-scaled-[11px]">
            <span class="iris-stream-dot iris-stream-dot-{look}" data-step-motion aria-hidden="true"></span>
            {#if headerTask}
              <span class="iris-stream-status-model" data-stream-model>{headerModel}</span>
              <span class="iris-stream-status-sep" aria-hidden="true">·</span>
            {/if}
            <span class="iris-stream-status-text" data-stream-status data-subagent-state={look}>{statusLine}</span>
          </div>
        </div>
        <button
          type="button"
          class="iris-stream-close iris-focus-ring"
          aria-label="Back to roster"
          title="Back to roster"
          bind:this={backButton}
          data-stream-close
          onclick={close}
        >
          <span class="text-scaled-[11px]">← Roster</span>
        </button>
      </header>

      <div class="iris-stream-main">
      <div class="iris-stream-scroll" data-stream-body bind:this={scrollEl} onscroll={syncFollow}>
      <div class="iris-stream-flow" bind:this={flowEl}>
        {#each turnEntries as entry (entry.turn.id)}
          {@const turn = entry.turn}
          {@const turnFoldOpen = Boolean(foldOpen[turn.id])}
          {@const showEarlierHere = entry.isFirst && Boolean(olderCursor && messages)}
          {@const showStepsBlock = turn.steps.length > 0 || (entry.isLast && liveWorker && supported) || showEarlierHere}
          {#if entry.isFirst && turn.initial}
            <div class="iris-stream-task text-scaled-[12px]" data-stream-task>
              <div class="iris-stream-task-label text-scaled-[9.5px]">Assigned task</div>
              <div class="iris-stream-task-text" class:iris-stream-task-cut={longTask && !taskOpen}>{turn.prompt || view.task}</div>
              {#if longTask}
                <button
                  type="button"
                  class="iris-stream-more iris-focus-ring text-scaled-[10.5px]"
                  aria-expanded={taskOpen}
                  data-stream-task-toggle
                  onclick={toggleTask}
                >
                  {taskOpen ? 'Show less' : 'Show the whole task'}
                </button>
              {/if}
            </div>
          {:else if turn.prompt}
            <div
              class="iris-stream-task iris-stream-followup text-scaled-[12px]"
              class:iris-stream-followup-steer={turn.steer}
              data-stream-followup
              data-stream-user-kind={turn.steer ? 'steer' : 'followup'}
            >
              <div class="iris-stream-task-label text-scaled-[9.5px]">
                {turn.steer ? 'Steer' : 'Follow-up'}
              </div>
              <div class="iris-stream-task-text">{turn.prompt}</div>
            </div>
          {/if}

          {#if entry.isFirst}
            {#if !supported}
              <div class="iris-stream-note text-scaled-[11px]" data-stream-legacy-note>
                Read-only over the legacy HTTP API. Switch this host to the native session connection
                for the transcript, steer, reply and stop.
              </div>
            {:else if loadError}
              <div class="iris-stream-note iris-stream-note-err text-scaled-[11px]" role="status" data-stream-error>
                <span>Could not read this sub-agent's transcript; showing what is known. It is read again when the gateway answers.</span>
                <button type="button" class="iris-stream-more iris-focus-ring" data-stream-retry onclick={retryLoad}>
                  Retry
                </button>
              </div>
            {/if}

            {#if blocked}
              <div class="iris-stream-note iris-stream-note-err text-scaled-[11px]">
                This sub-agent reached a command that needs approval, and a background sub-agent cannot
                ask for one. Ask the parent chat to run that step itself.
              </div>
            {/if}
          {/if}

          {#if turn.reasoning}
            <div class="iris-stream-section text-scaled-[10px]">
              <span>Reasoning</span>
              <span>{entry.isLast ? (liveWorker ? 'latest' : 'final') : ''}</span>
            </div>
            <div class="iris-stream-reasoning text-scaled-[12px]" data-stream-reasoning>
              <ReplyMarkdown text={turn.reasoning} {agentId} {cwd} streaming={entry.isLast && liveWorker} {onPreview} />
            </div>
          {/if}

          {#if showStepsBlock}
            <div class="iris-stream-section text-scaled-[10px]">
              <span>Tool calls</span>
              <span>{turn.steps.length > 0 ? viewport.compact ? 'tap a step' : 'click a step' : 'none yet'}</span>
            </div>
            <div class="iris-stream-steps" data-stream-steps>
              {#if showEarlierHere}
                <div class="iris-stream-earlier text-scaled-[11px]" data-stream-earlier>
                  <button
                    type="button"
                    class="iris-stream-more iris-focus-ring"
                    disabled={loadingOlder}
                    data-stream-load-older
                    onclick={() => void loadOlder()}
                  >
                    {loadingOlder ? 'Reading earlier steps…' : 'Show earlier steps'}
                  </button>
                  {#if olderError}
                    <span role="status" data-stream-older-error>Could not read them: {olderError}</span>
                  {/if}
                </div>
              {/if}
              {#if entry.groups.folded.length > 0}
                <div class="iris-stream-fold" data-stream-fold>
                  <button
                    type="button"
                    class="iris-stream-fold-row iris-focus-ring text-scaled-[11px]"
                    aria-expanded={turnFoldOpen}
                    aria-controls="stream-fold-{uid}-{turn.id}"
                    data-stream-fold-toggle
                    onclick={() => toggleFold(turn.id)}
                  >
                    <svg class="iris-stream-fold-chevron" viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
                      <path d="M4 2l4 4-4 4" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
                    </svg>
                    <span class="iris-stream-fold-text" title={entry.groups.summary} data-stream-fold-summary>{entry.groups.summary}</span>
                    {#if entry.groups.failed > 0}
                      <span class="iris-stream-fold-failed" data-stream-fold-failed>{entry.groups.failed} failed</span>
                    {/if}
                  </button>
                  {#if turnFoldOpen}
                    <div id="stream-fold-{uid}-{turn.id}" class="iris-stream-fold-steps" data-stream-fold-steps>
                      {#each entry.groups.folded as step (step.id)}
                        {@render stepRow(step)}
                      {/each}
                    </div>
                  {/if}
                </div>
              {/if}
              {#each entry.groups.shown as step (step.id)}
                {@render stepRow(step)}
              {/each}
              {#if entry.isLast && liveWorker && supported}
                <div class="iris-stream-step" data-stream-tail>
                  <button
                    type="button"
                    class="iris-stream-step-row iris-focus-ring text-scaled-[11.5px]"
                    aria-expanded={tailOpen}
                    aria-controls="stream-tail-{uid}"
                    data-stream-tail-toggle
                    onclick={toggleTail}
                  >
                    <span class="iris-stream-spin" data-step-motion aria-hidden="true"></span>
                    <span class="iris-stream-step-name text-scaled-[11px]">live log</span>
                    <span class="iris-stream-step-arg">The sub-agent's own output as it runs</span>
                  </button>
                  {#if tailOpen}
                    <div id="stream-tail-{uid}" class="iris-stream-step-out text-scaled-[11px]" data-stream-tail-text>
                      {#if tailError}
                        <!-- Said even over lines read earlier, which would otherwise pass for current. -->
                        <div class="iris-stream-step-hint iris-stream-step-hint-err" role="status" data-stream-tail-error>
                          The log could not be read: {tailError}{tail?.available && tail.text
                            ? '. These are the last lines that were read.'
                            : ''}
                        </div>
                      {/if}
                      {#if tail?.available && tail.text}
                        {#if tail.truncated}
                          <div class="iris-stream-step-hint">Only the end of the log is shown.</div>
                        {/if}
                        <pre>{tail.text}</pre>
                      {:else if tailError}
                        <!-- Nothing to show under the error. -->
                      {:else if tail}
                        <div class="iris-stream-step-hint">This sub-agent has no live log.</div>
                      {:else}
                        <div class="iris-stream-step-hint">Reading the log…</div>
                      {/if}
                    </div>
                  {/if}
                </div>
              {/if}
            </div>
          {/if}

          {#if entry.isLast}
            {#if liveWorker}
              <div class="iris-stream-live text-scaled-[12px]" role="status" data-stream-live>
                <span class="iris-stream-spin" data-step-motion aria-hidden="true"></span>
                <span>{liveLine}</span>
              </div>
            {:else if turn.output}
              <div class="iris-stream-section text-scaled-[10px]" data-stream-output-head>
                <span>Returned output</span><span>{formatSubagentDuration(worker, secondTick.now)}</span>
              </div>
              <div class="iris-stream-reply text-scaled-[12.5px]" data-stream-output>
                <ReplyMarkdown text={turn.output} {agentId} {cwd} {onPreview} />
              </div>
            {:else}
              <div class="iris-stream-note text-scaled-[11px]" data-stream-no-output>
                {loading && !messages
                  ? 'Reading what this sub-agent returned…'
                  : transcriptMissing
                    ? 'The gateway has no stored transcript for this sub-agent, so its steps and output cannot be shown.'
                    : `${subagentStatusLabel(worker.status)} without any output text.`}
              </div>
            {/if}
          {:else if turn.output}
            <div class="iris-stream-section text-scaled-[10px]" data-stream-turn-output-head>
              <span>Reply</span><span></span>
            </div>
            <div class="iris-stream-reply text-scaled-[12.5px]" data-stream-turn-output>
              <ReplyMarkdown text={turn.output} {agentId} {cwd} {onPreview} />
            </div>
          {/if}
        {/each}
      </div>
      </div>
        {#if open && sawLive && !following}
          <button
            type="button"
            class="iris-stream-jump iris-focus-ring text-scaled-[11px]"
            data-stream-jump
            onclick={jumpToLatest}
          >
            <svg viewBox="0 0 12 12" width="9" height="9" aria-hidden="true">
              <path d="M6 2v8M2.5 6.5L6 10l3.5-3.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
            Jump to latest
          </button>
        {/if}
      </div>

      {#if supported && open}
        <footer class="iris-stream-foot" data-stream-foot data-stream-foot-mode={liveWorker ? 'steer' : 'reply'}>
          {#if footNotice}
            <div
              class="iris-stream-foot-note iris-stream-foot-note-{footNotice.tone} text-scaled-[11px]"
              role="status"
              data-stream-notice
            >
              {footNotice.text}
            </div>
          {/if}
          <form
            class="iris-stream-foot-row"
            onsubmit={(event) => {
              event.preventDefault();
              if (liveWorker) void handleSteer();
              else void handleReply();
            }}
          >
            <input
              type="text"
              class="iris-stream-steer text-scaled-[12px]"
              bind:value={steerText}
              bind:this={steerInput}
              disabled={liveWorker
                ? !worker.acceptingSteer || steering || stopping
                : replying || stopping}
              placeholder={liveWorker
                ? worker.acceptingSteer
                  ? `Steer ${subagentModelName(worker)}…`
                  : 'Not taking steering yet'
                : `Reply to ${subagentModelName(worker)}…`}
              aria-label={liveWorker ? 'Steer this sub-agent' : 'Reply to this sub-agent'}
              data-stream-steer={liveWorker ? '' : undefined}
              data-stream-reply={!liveWorker ? '' : undefined}
            />
            {#if liveWorker}
              <button
                type="submit"
                class="iris-stream-btn iris-focus-ring text-scaled-[11.5px]"
                disabled={!worker.acceptingSteer || steering || stopping || !steerText.trim()}
                data-stream-steer-send
              >
                {steering ? 'Sending…' : 'Steer'}
              </button>
              <button
                type="button"
                class="iris-stream-btn iris-stream-btn-stop iris-focus-ring text-scaled-[11.5px]"
                disabled={stopping}
                data-stream-stop
                onclick={() => void handleStop()}
              >
                {stopping ? 'Stopping…' : 'Stop'}
              </button>
            {:else}
              <button
                type="submit"
                class="iris-stream-btn iris-stream-btn-reply iris-focus-ring text-scaled-[11.5px]"
                disabled={replying || stopping || !steerText.trim()}
                data-stream-reply-send
              >
                {replying ? 'Sending…' : 'Reply'}
              </button>
            {/if}
          </form>
        </footer>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .iris-stream-pane {
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 0;
    overflow-y: auto;
    overscroll-behavior: contain;
  }

  .iris-stream-head {
    display: flex;
    flex: none;
    align-items: center;
    gap: 7px;
    padding: 7px 9px;
    border-bottom: 1px solid var(--glass-hairline);
    background: linear-gradient(180deg, var(--model-tint-bg, transparent), transparent);
  }
  .iris-stream-who {
    flex: 1;
    min-width: 0;
  }
  .iris-stream-name {
    overflow: hidden;
    color: var(--ink);
    font-weight: 400;
    line-height: 1.2;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-stream-status {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    margin-top: 2px;
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
  }
  .iris-stream-status-model {
    flex: 0 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-stream-status-sep,
  .iris-stream-status-text {
    flex: none;
    white-space: nowrap;
  }
  .iris-stream-dot {
    flex: none;
    width: 7px;
    height: 7px;
    border-radius: 50%;
    background: var(--text-dim);
  }
  .iris-stream-dot-working {
    background: var(--model-tint-halo, var(--accent));
    box-shadow: 0 0 10px var(--model-tint-halo, var(--accent));
    animation: iris-stream-breathe 1.7s ease-in-out infinite;
  }
  .iris-stream-dot-returned {
    background: var(--ok);
    box-shadow: 0 0 8px var(--ok-edge);
  }
  .iris-stream-dot-failed {
    background: var(--err);
    box-shadow: 0 0 8px var(--err-edge);
  }
  .iris-stream-dot-stopped {
    background: var(--warn);
    box-shadow: 0 0 8px var(--warn-edge);
  }
  .iris-stream-close {
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 26px;
    padding: 0 9px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-pill-quiet);
    color: var(--text-muted);
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-stream-close:hover {
    background: var(--subagent-pill-quiet-hover);
    color: var(--ink);
  }

  /* The scrolled stream, with Jump to latest floating over its lower edge. */
  .iris-stream-main {
    position: relative;
    display: flex;
    flex: 1;
    flex-direction: column;
    min-height: 4rem;
  }
  .iris-stream-scroll {
    flex: 1;
    min-height: 0;
    overflow-y: auto;
    /* Following the end is the pane's doing; the browser's own anchoring would fight it. */
    overflow-anchor: none;
  }
  .iris-stream-flow {
    display: flex;
    flex-direction: column;
    gap: 12px;
    padding: 14px 14px 20px;
  }
  .iris-stream-jump {
    position: absolute;
    bottom: 10px;
    left: 50%;
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 5px 11px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-stream-foot);
    box-shadow: inset 0 0 0 1px var(--model-tint-edge, var(--glass-hairline));
    color: var(--text-muted);
    font-weight: 400;
    white-space: nowrap;
    cursor: pointer;
    transform: translateX(-50%);
    -webkit-backdrop-filter: blur(10px);
    backdrop-filter: blur(10px);
    transition: color 150ms ease;
  }
  .iris-stream-jump:hover {
    color: var(--ink);
  }

  /* The task reads as the message that started this small chat: on the right. */
  .iris-stream-task {
    align-self: flex-end;
    max-width: 92%;
    padding: 9px 13px;
    border-radius: 18px 18px 5px 18px;
    background: var(--subagent-stream-task);
    box-shadow: inset 0 0 0 1px var(--subagent-stream-task-edge);
    color: var(--ink);
    line-height: 1.5;
  }
  .iris-stream-task-label {
    margin-bottom: 3px;
    color: var(--accent-ink);
    font-weight: 400;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .iris-stream-followup {
    margin-top: 4px;
  }
  .iris-stream-followup-steer .iris-stream-task-label {
    color: var(--warn-ink, var(--accent-ink));
  }
  .iris-stream-task-text {
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .iris-stream-task-cut {
    display: -webkit-box;
    overflow: hidden;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 6;
    line-clamp: 6;
  }
  .iris-stream-more {
    margin-top: 4px;
    padding: 0;
    border: 0;
    background: transparent;
    color: var(--accent-ink);
    font-weight: 400;
    cursor: pointer;
  }
  .iris-stream-more:hover {
    text-decoration: underline;
  }

  .iris-stream-section {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 0 4px;
    color: var(--text-dim);
    font-weight: 400;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .iris-stream-reasoning {
    padding: 10px 13px;
    border-radius: 18px;
    background: var(--subagent-stream-well);
    box-shadow: inset 0 0 0 1px var(--subagent-stream-well-edge);
    color: var(--text-muted);
    font-style: italic;
    line-height: 1.55;
    overflow-wrap: anywhere;
  }

  .iris-stream-steps {
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  /* A step is one light line: no box of its own until it is opened. */
  .iris-stream-step {
    border-radius: 9px;
    transition: background 140ms ease;
  }
  .iris-stream-step:hover {
    background: var(--subagent-row-wash-hover);
  }
  .iris-stream-step[data-step-open] {
    margin: 2px 0;
    background: var(--subagent-stream-well);
    box-shadow: inset 0 0 0 1px var(--subagent-stream-well-edge);
  }
  /* The older finished steps, folded into one line. */
  .iris-stream-fold-row {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    padding: 3px 8px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: var(--text-dim);
    text-align: left;
    cursor: pointer;
    transition:
      background 140ms ease,
      color 140ms ease;
  }
  .iris-stream-fold-row:hover {
    background: var(--subagent-row-wash-hover);
    color: var(--text-muted);
  }
  .iris-stream-fold-chevron {
    flex: none;
    width: 11px;
    transition: transform 140ms ease;
  }
  .iris-stream-fold-row[aria-expanded='true'] .iris-stream-fold-chevron {
    transform: rotate(90deg);
  }
  .iris-stream-fold-text {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-stream-fold-failed {
    flex: none;
    color: var(--err-ink);
  }
  .iris-stream-fold-steps {
    display: flex;
    flex-direction: column;
    gap: 1px;
    margin: 1px 0 3px 13px;
    padding-left: 5px;
    border-left: 1px solid var(--glass-hairline);
  }
  .iris-stream-earlier {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
    padding: 0 8px 3px;
    color: var(--err-ink);
  }
  .iris-stream-earlier .iris-stream-more {
    margin-top: 0;
  }
  .iris-stream-earlier .iris-stream-more:disabled {
    color: var(--text-dim);
    cursor: default;
    text-decoration: none;
  }
  .iris-stream-step-row {
    display: flex;
    align-items: center;
    gap: 7px;
    width: 100%;
    padding: 3px 8px;
    border: 0;
    border-radius: 9px;
    background: transparent;
    color: inherit;
    text-align: left;
    cursor: pointer;
  }
  .iris-stream-step-name {
    flex: none;
    max-width: 45%;
    overflow: hidden;
    color: var(--accent-ink);
    font-family: var(--font-mono);
    font-weight: 400;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-stream-step-arg {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    color: var(--text-muted);
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-stream-step-time {
    flex: none;
    color: var(--text-dim);
    font-family: var(--font-mono);
    font-variant-numeric: tabular-nums;
  }
  .iris-stream-mark {
    flex: none;
    width: 11px;
    color: var(--text-dim);
    font-weight: 400;
    line-height: 1;
    text-align: center;
  }
  .iris-stream-mark-ok {
    color: var(--ok);
  }
  .iris-stream-mark-err {
    color: var(--err);
  }
  .iris-stream-spin {
    flex: none;
    width: 10px;
    height: 10px;
    border: 1.6px solid var(--subagent-pill-quiet-hover);
    border-top-color: var(--model-tint-halo, var(--accent));
    border-radius: 50%;
    animation: iris-stream-spin 0.8s linear infinite;
  }
  .iris-stream-step-out {
    margin: 0 8px;
    padding: 6px 0 8px;
    border-top: 1px dashed var(--glass-hairline);
    color: var(--text-muted);
    line-height: 1.45;
  }
  .iris-stream-step-out pre {
    max-height: 260px;
    margin: 0;
    overflow: auto;
    font-family: var(--font-mono);
    overflow-wrap: anywhere;
    white-space: pre-wrap;
  }
  .iris-stream-step-label {
    margin: 6px 0 2px;
    color: var(--text-dim);
    font-weight: 400;
    letter-spacing: 0.08em;
    text-transform: uppercase;
  }
  .iris-stream-step-label:first-child {
    margin-top: 0;
  }
  .iris-stream-step-hint {
    color: var(--text-dim);
  }
  .iris-stream-step-hint-err {
    margin-bottom: 4px;
    color: var(--err-ink);
  }

  /* The answer reads as the reply of this small chat: on the left, in the model's edge. */
  .iris-stream-reply {
    padding: 12px 14px;
    border-radius: 18px 18px 18px 5px;
    background: var(--subagent-stream-reply);
    box-shadow: inset 0 0 0 1px var(--model-tint-edge, var(--glass-hairline));
    color: var(--text);
    line-height: 1.58;
    overflow-wrap: anywhere;
  }
  .iris-stream-live {
    display: inline-flex;
    align-items: center;
    align-self: flex-start;
    gap: 8px;
    max-width: 100%;
    padding: 8px 13px;
    border-radius: 999px;
    background: var(--model-tint-bg, var(--subagent-pill-quiet));
    color: var(--model-tint-ink, var(--ink));
  }
  .iris-stream-live > span:last-child {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .iris-stream-note {
    padding: 0 4px;
    color: var(--text-dim);
    line-height: 1.5;
  }
  .iris-stream-note-err {
    display: flex;
    flex-direction: column;
    align-items: flex-start;
    padding: 8px 12px;
    border-radius: 14px;
    background: var(--subagent-stream-well);
    box-shadow: inset 0 0 0 1px var(--err-edge);
    color: var(--err-ink);
  }

  .iris-stream-foot {
    display: flex;
    flex: none;
    flex-direction: column;
    gap: 7px;
    padding: 6px 8px;
    border-top: 1px solid var(--glass-hairline);
    background: var(--subagent-stream-foot);
  }
  .iris-stream-foot-row {
    display: flex;
    align-items: center;
    gap: 7px;
  }
  .iris-stream-foot-note {
    padding: 0 6px;
    color: var(--text-muted);
  }
  .iris-stream-foot-note-ok {
    color: var(--ok);
  }
  .iris-stream-foot-note-err {
    color: var(--err-ink);
  }
  .iris-stream-steer {
    flex: 1;
    min-width: 0;
    padding: 8px 13px;
    border: 0;
    border-radius: 999px;
    outline: none;
    background: var(--subagent-row-wash-hover);
    box-shadow: inset 0 0 0 1px var(--subagent-pill-quiet-hover);
    color: var(--ink);
  }
  .iris-stream-steer::placeholder {
    color: var(--text-dim);
  }
  .iris-stream-steer:focus {
    box-shadow: inset 0 0 0 1px var(--model-tint-halo, var(--accent));
  }
  .iris-stream-steer:disabled {
    opacity: 0.55;
  }
  .iris-stream-btn {
    flex: none;
    padding: 6px 12px;
    border: 0;
    border-radius: 999px;
    background: var(--subagent-pill-quiet);
    color: var(--text-muted);
    font-weight: 400;
    white-space: nowrap;
    cursor: pointer;
    transition:
      background 150ms ease,
      color 150ms ease;
  }
  .iris-stream-btn:hover:not(:disabled) {
    background: var(--subagent-pill-quiet-hover);
    color: var(--ink);
  }
  .iris-stream-btn:disabled {
    opacity: 0.45;
    cursor: default;
  }
  .iris-stream-btn-stop:hover:not(:disabled) {
    background: var(--subagent-stream-stop);
    color: var(--err-ink);
  }
  .iris-stream-btn-reply:not(:disabled) {
    background: var(--model-tint-bg, var(--subagent-pill-quiet));
    color: var(--model-tint-ink, var(--ink));
  }
  .iris-stream-btn-reply:hover:not(:disabled) {
    box-shadow: inset 0 0 0 1px var(--model-tint-edge, var(--glass-hairline));
    color: var(--ink);
  }

  @keyframes iris-stream-spin {
    to {
      transform: rotate(360deg);
    }
  }
  @keyframes iris-stream-breathe {
    0%,
    100% {
      opacity: 0.95;
      transform: scale(1);
    }
    50% {
      opacity: 0.45;
      transform: scale(0.92);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-stream-step,
    .iris-stream-fold-row,
    .iris-stream-fold-chevron,
    .iris-stream-jump,
    .iris-stream-close,
    .iris-stream-btn {
      transition: none;
    }
    .iris-stream-spin,
    .iris-stream-dot-working {
      animation: none;
    }
  }
</style>

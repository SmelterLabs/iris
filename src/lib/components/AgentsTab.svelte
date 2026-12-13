<script lang="ts">
  import { onDestroy, tick, untrack } from 'svelte';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import { compareCounterpart, subagentMenuItems } from '../contextMenus/subagents';
  import { subagentInspection } from '../subagentInspection.svelte';
  import {
    getSubagentTail,
    getSubagentTranscript,
    steerSubagent,
    stopSubagent,
  } from '../ipc';
  import type { RightRailTabProps } from '../rightRailTabs';
  import {
    isSubagentActive,
    type AgentsTabApi,
    type SubagentState,
    type SubagentTailResponse,
    type SubagentTranscriptResponse,
  } from '../subagents';
  import {
    formatCompactTokens,
    formatSubagentActivityLine,
    formatSubagentDuration,
    isApprovalBlockedSummary,
    subagentStatusLabel,
    subagentStatusTone,
    subagentTitle,
    summarizeSubagentBatch,
    type SubagentTone,
  } from '../subagentView';
  import type { PersistedMessage } from '../types';
  import ModelLabel from './ModelLabel.svelte';
  import SubagentRow from './SubagentRow.svelte';

  const defaultApi: AgentsTabApi = {
    getTail: getSubagentTail,
    getTranscript: getSubagentTranscript,
    steer: steerSubagent,
    stop: stopSubagent,
  };

  interface Props extends RightRailTabProps {
    /** Injectable backend client for tests. */
    api?: AgentsTabApi;
  }

  let { active, context, api = defaultApi }: Props = $props();

  type DetailView = 'activity' | 'transcript' | 'log';

  const session = $derived(context.session);
  const roster = $derived(context.subagents ?? null);
  const items = $derived(roster?.items ?? []);
  const supported = $derived(roster ? roster.supported : true);
  const summary = $derived(summarizeSubagentBatch(items));
  const hasAnyActive = $derived(items.some((item) => isSubagentActive(item.status)));

  // The host's selection is the one that counts when it keeps one (it is shared with the
  // sub-agent pills in the chat, which can also clear it); the tab keeps its own otherwise.
  let localSelectedId = $state<string | null>(null);
  const selectedId = $derived(
    context.onSelectSubagent ? (context.selectedSubagentId ?? null) : localSelectedId,
  );
  const selectedWorker = $derived<SubagentState | null>(
    selectedId ? (items.find((item) => item.subagentId === selectedId) ?? null) : null,
  );

  let detailView = $state<DetailView>('activity');
  let tailLoading = $state(false);
  let tailError = $state<string | null>(null);
  let tailData = $state<SubagentTailResponse | null>(null);

  let transcriptLoading = $state(false);
  let transcriptError = $state<string | null>(null);
  let transcriptData = $state<SubagentTranscriptResponse | null>(null);

  let steerText = $state('');
  let steering = $state(false);
  let steerNotice = $state<{ tone: 'ok' | 'warn' | 'err'; text: string } | null>(null);
  let stopping = $state(false);
  let stopNotice = $state<string | null>(null);

  let nowMs = $state(Date.now());
  let ticker: ReturnType<typeof setInterval> | null = null;
  let tailToken = 0;
  let transcriptToken = 0;

  $effect(() => {
    if (active && hasAnyActive) {
      nowMs = Date.now();
      if (!ticker) {
        ticker = setInterval(() => {
          nowMs = Date.now();
        }, 1000);
      }
    } else if (ticker) {
      clearInterval(ticker);
      ticker = null;
    }
  });

  onDestroy(() => {
    if (ticker) clearInterval(ticker);
  });

  function selectWorker(subagentId: string | null) {
    localSelectedId = subagentId;
    context.onSelectSubagent?.(subagentId);
  }

  // Everything the tab holds about one worker (notices, a half-written steer, loaded log
  // and transcript, the open view) is dropped whenever the worker shown changes, whether
  // the change came from this tab or from outside it, as when a sub-agent pill swaps
  // workers. Declared before the loader below so a swap never loads for the old view.
  $effect(() => {
    void selectedId;
    tailToken += 1;
    transcriptToken += 1;
    steerText = '';
    steerNotice = null;
    stopNotice = null;
    tailError = null;
    transcriptError = null;
    tailData = null;
    transcriptData = null;
    tailLoading = false;
    transcriptLoading = false;
    detailView = 'activity';
  });

  async function loadTail(worker: SubagentState) {
    if (!session || !supported) return;
    const token = ++tailToken;
    tailLoading = true;
    tailError = null;
    try {
      const res = await api.getTail(session.agentId, session.id, worker.subagentId);
      if (token !== tailToken) return;
      tailData = res;
    } catch (err) {
      if (token !== tailToken) return;
      tailError = err instanceof Error ? err.message : String(err);
    } finally {
      if (token === tailToken) tailLoading = false;
    }
  }

  async function loadTranscript(worker: SubagentState) {
    if (!session || !supported) return;
    const token = ++transcriptToken;
    transcriptLoading = true;
    transcriptError = null;
    try {
      const res = await api.getTranscript(session.agentId, session.id, worker.subagentId, 200, null);
      if (token !== transcriptToken) return;
      transcriptData = res;
    } catch (err) {
      if (token !== transcriptToken) return;
      transcriptError = err instanceof Error ? err.message : String(err);
    } finally {
      if (token === transcriptToken) transcriptLoading = false;
    }
  }

  $effect(() => {
    const worker = selectedWorker;
    const view = detailView;
    if (!active || !worker || !session || !supported) return;
    if (view === 'log' && (!tailData || tailData.subagentId !== worker.subagentId)) {
      void loadTail(worker);
    } else if (
      view === 'transcript' &&
      (!transcriptData || transcriptData.subagentId !== worker.subagentId)
    ) {
      void loadTranscript(worker);
    }
  });

  async function handleSteer() {
    const worker = selectedWorker;
    const text = steerText.trim();
    if (!session || !worker || !text || steering || !supported || !worker.live) return;
    steering = true;
    steerNotice = null;
    try {
      const res = await api.steer(session.agentId, session.id, worker.subagentId, text);
      if (res.status === 'queued') {
        steerText = '';
        steerNotice = { tone: 'ok', text: 'Queued for worker on its next step.' };
      } else if (res.status === 'rejected') {
        steerNotice = {
          tone: 'warn',
          text: 'Rejected — worker is no longer accepting steering input.',
        };
      } else {
        steerNotice = { tone: 'warn', text: `Server status: ${res.status}` };
      }
    } catch (err) {
      steerNotice = {
        tone: 'err',
        text: err instanceof Error ? err.message : String(err),
      };
    } finally {
      steering = false;
    }
  }

  async function handleStop() {
    const worker = selectedWorker;
    if (!session || !worker || stopping || !supported || !worker.live) return;
    stopping = true;
    stopNotice = null;
    try {
      const res = await api.stop(session.agentId, session.id, worker.subagentId);
      stopNotice = res.found
        ? 'Stop requested — worker is winding down.'
        : 'Worker was already finished.';
      context.onRefreshSubagents?.();
    } catch (err) {
      stopNotice = err instanceof Error ? err.message : String(err);
    } finally {
      stopping = false;
    }
  }

  // --- Right-click menu and requests from it ---------------------------------------------
  let steerInput = $state<HTMLInputElement | null>(null);

  /** Show a worker and ask its detail view for one thing (see `subagentInspection.request`). */
  function ask(subagentId: string, kind: 'steer' | 'stop') {
    subagentInspection.request(subagentId, kind);
    selectWorker(subagentId);
  }

  /** What a right-click on a worker's row offers (`contextMenus/subagents.ts`). */
  function workerMenu(worker: SubagentState): MenuEntry[] {
    const id = worker.subagentId;
    const compare = context.onCompareSubagents;
    return subagentMenuItems(
      { worker, supported, workerCount: items.length },
      {
        open: () => selectWorker(id),
        steer: () => ask(id, 'steer'),
        stop: () => ask(id, 'stop'),
        compare: compare ? () => compare(id, compareCounterpart(items, id)) : null,
        copyOutput: () => copyText(worker.summary ?? '').catch(() => {}),
      },
    );
  }

  // A request made from a menu (this tab's rows, the pills in the chat) is carried out once
  // its worker is the one shown. Declared after the reset above, so its notice is kept.
  $effect(() => {
    const worker = selectedWorker;
    const pending = subagentInspection.command;
    if (!active || !worker || !pending || pending.subagentId !== worker.subagentId) return;
    untrack(() => {
      const kind = subagentInspection.takeCommand(worker.subagentId);
      if (kind === 'stop') void handleStop();
      else if (kind === 'steer') void tick().then(() => steerInput?.focus());
    });
  });

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('agents', () => {
      const refresh = context.onRefreshSubagents;
      return { reload: session && refresh ? { run: refresh } : null };
    }),
  );

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Escape' && selectedWorker) {
      event.stopPropagation();
      selectWorker(null);
    }
  }

  function dotClass(tone: SubagentTone, pulsing: boolean): string {
    const base =
      tone === 'info'
        ? 'bg-sky-400'
        : tone === 'ok'
          ? 'bg-emerald-400'
          : tone === 'err'
            ? 'bg-rose-400'
            : tone === 'warn'
              ? 'bg-amber-400'
              : 'bg-zinc-400';
    return pulsing ? `${base} animate-pulse` : base;
  }

  function messageText(msg: PersistedMessage): string {
    if (typeof msg.display_content === 'string' && msg.display_content.trim().length > 0) {
      return msg.display_content;
    }
    return typeof msg.content === 'string' ? msg.content : '';
  }
</script>

<!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
<div
  class="flex h-full min-h-0 flex-col"
  role="region"
  aria-label="Sub-agents"
  onkeydown={handleKeydown}
  data-agents-tab
>
  {#if !session}
    <div class="flex flex-1 items-center justify-center p-6 text-center text-xs iris-dim">
      Select a chat to inspect its delegated sub-agents.
    </div>
  {:else if !supported && items.length === 0}
    <div class="p-4">
      <div class="iris-card-subtle space-y-1.5 rounded-lg p-3 text-xs">
        <div class="font-medium iris-ink">Native session connection required</div>
        <p class="leading-relaxed iris-muted">
          This host is connected over the legacy HTTP API. Live sub-agent inspection, transcripts,
          tail logs, steer, and stop are available on hosts using the native Hermes session
          connection.
        </p>
      </div>
    </div>
  {:else if selectedWorker}
    {@const tone = subagentStatusTone(selectedWorker.status)}
    {@const activeWorker = isSubagentActive(selectedWorker.status)}
    {@const inTok = formatCompactTokens(selectedWorker.inputTokens)}
    {@const outTok = formatCompactTokens(selectedWorker.outputTokens)}
    {@const blocked = isApprovalBlockedSummary(selectedWorker.summary)}

    <!-- Detail Header -->
    <div class="iris-hairline-b shrink-0 space-y-2 px-3 py-2.5">
      <div class="flex items-center justify-between gap-2">
        <button
          type="button"
          class="iris-control iris-focus-ring px-2 py-0.5 text-scaled-[11px]"
          onclick={() => selectWorker(null)}
        >
          ← All ({items.length})
        </button>
        <div class="flex items-center gap-1.5">
          {#if selectedWorker.live && supported}
            <button
              type="button"
              disabled={stopping}
              class="iris-btn-danger px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
              onclick={() => void handleStop()}
            >
              {stopping ? 'Stopping…' : 'Stop'}
            </button>
          {/if}
        </div>
      </div>

      <div class="space-y-1">
        <div class="text-scaled-[12.5px] font-medium leading-snug iris-ink">
          {subagentTitle(selectedWorker)}
        </div>
        <div class="flex flex-wrap items-center gap-1.5 text-scaled-[10.5px]">
          <span class="iris-pill inline-flex items-center gap-1.5 px-2 py-0.5">
            <span
              class="inline-block h-1.5 w-1.5 rounded-full {dotClass(tone, activeWorker)}"
              aria-hidden="true"
            ></span>
            <span class="iris-ink">{subagentStatusLabel(selectedWorker.status)}</span>
          </span>
          {#if selectedWorker.model}
            <span class="iris-pill px-2 py-0.5 iris-muted">
              <ModelLabel
                model={selectedWorker.model}
                provider={selectedWorker.provider}
                size="dense"
              />
            </span>
          {/if}
          <span class="font-mono iris-dim">{formatSubagentDuration(selectedWorker, nowMs)}</span>
          {#if selectedWorker.toolCount > 0}
            <span class="font-mono iris-dim">· {selectedWorker.toolCount} tools</span>
          {/if}
          {#if inTok || outTok}
            <span class="font-mono iris-dim">
              · {inTok ?? '0'} in / {outTok ?? '0'} out
            </span>
          {/if}
          {#if selectedWorker.apiCalls}
            <span class="font-mono iris-dim">· {selectedWorker.apiCalls} calls</span>
          {/if}
        </div>
      </div>

      {#if stopNotice}
        <div class="iris-tint-warn rounded px-2 py-1 text-scaled-[11px]">{stopNotice}</div>
      {/if}

      {#if blocked}
        <div class="iris-tint-err rounded px-2.5 py-1.5 text-scaled-[11px] leading-relaxed">
          This background worker hit a command that needed approval. Background child approvals
          are not yet wired in Hermes — ask the parent chat to run that step interactively.
        </div>
      {/if}

      <!-- Detail sub-tabs -->
      <div class="flex items-center gap-1 pt-0.5" role="tablist" aria-label="Worker view">
        <button
          type="button"
          role="tab"
          aria-selected={detailView === 'activity'}
          class="rounded px-2 py-1 text-scaled-[11px] {detailView === 'activity'
            ? 'iris-control-active font-medium'
            : 'iris-wash-hover iris-muted'}"
          onclick={() => (detailView = 'activity')}
        >
          Activity
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={detailView === 'transcript'}
          disabled={!supported}
          class="rounded px-2 py-1 text-scaled-[11px] disabled:opacity-40 {detailView === 'transcript'
            ? 'iris-control-active font-medium'
            : 'iris-wash-hover iris-muted'}"
          onclick={() => (detailView = 'transcript')}
        >
          Transcript
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={detailView === 'log'}
          disabled={!supported}
          class="rounded px-2 py-1 text-scaled-[11px] disabled:opacity-40 {detailView === 'log'
            ? 'iris-control-active font-medium'
            : 'iris-wash-hover iris-muted'}"
          onclick={() => (detailView = 'log')}
        >
          Live log
        </button>
      </div>
    </div>

    <!-- Detail Body -->
    <div class="min-h-0 flex-1 overflow-y-auto px-3 py-2.5 text-xs">
      {#if detailView === 'activity'}
        <div class="space-y-3">
          {#if selectedWorker.summary}
            <section class="space-y-1">
              <div class="text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                Outcome
              </div>
              <div class="iris-card-subtle whitespace-pre-wrap break-words rounded-lg p-2.5 leading-relaxed iris-text">
                {selectedWorker.summary}
              </div>
            </section>
          {/if}

          {#if selectedWorker.lastThinking}
            <section class="space-y-1">
              <div class="text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                Latest reasoning
              </div>
              <div class="iris-card-subtle whitespace-pre-wrap break-words rounded-lg p-2.5 text-scaled-[11.5px] leading-relaxed iris-muted">
                {selectedWorker.lastThinking}
              </div>
            </section>
          {/if}

          {#if selectedWorker.recentTools.length > 0}
            <section class="space-y-1">
              <div class="text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                Recent tools ({selectedWorker.recentTools.length})
              </div>
              <ul class="space-y-1">
                {#each [...selectedWorker.recentTools].reverse() as step, i (i)}
                  <li class="iris-card-subtle rounded px-2 py-1.5 font-mono text-scaled-[11px]">
                    <span class="font-semibold iris-ink">{step.tool}</span>
                    {#if step.preview}
                      <span class="ml-1.5 break-all iris-muted">{step.preview}</span>
                    {/if}
                  </li>
                {/each}
              </ul>
            </section>
          {:else if selectedWorker.lastTool}
            <section class="space-y-1">
              <div class="text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                Latest tool
              </div>
              <div class="iris-card-subtle rounded px-2 py-1.5 font-mono text-scaled-[11px] iris-ink">
                {selectedWorker.lastTool}
                {#if selectedWorker.lastToolPreview}
                  <span class="ml-1.5 iris-muted">{selectedWorker.lastToolPreview}</span>
                {/if}
              </div>
            </section>
          {/if}

          {#if selectedWorker.filesWritten.length > 0 || selectedWorker.filesRead.length > 0}
            <section class="space-y-1.5">
              <div class="text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                Files touched
              </div>
              {#if selectedWorker.filesWritten.length > 0}
                <div class="space-y-0.5">
                  <div class="text-scaled-[10.5px] iris-muted">Written</div>
                  <ul class="space-y-0.5 font-mono text-scaled-[10.5px] iris-ink">
                    {#each selectedWorker.filesWritten as file (file)}
                      <li class="truncate" title={file}>{file}</li>
                    {/each}
                  </ul>
                </div>
              {/if}
              {#if selectedWorker.filesRead.length > 0}
                <div class="space-y-0.5">
                  <div class="text-scaled-[10.5px] iris-muted">Read</div>
                  <ul class="space-y-0.5 font-mono text-scaled-[10.5px] iris-muted">
                    {#each selectedWorker.filesRead as file (file)}
                      <li class="truncate" title={file}>{file}</li>
                    {/each}
                  </ul>
                </div>
              {/if}
            </section>
          {/if}

          {#if !selectedWorker.summary && !selectedWorker.lastThinking && selectedWorker.recentTools.length === 0 && !selectedWorker.lastTool}
            <div class="py-6 text-center iris-dim">
              {formatSubagentActivityLine(selectedWorker)}
            </div>
          {/if}
        </div>
      {:else if detailView === 'transcript'}
        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-scaled-[10.5px] iris-dim">
              {transcriptData?.messages.length ?? 0} messages
            </span>
            <button
              type="button"
              disabled={transcriptLoading}
              class="iris-control px-2 py-0.5 text-scaled-[10.5px] disabled:opacity-40"
              onclick={() => void loadTranscript(selectedWorker)}
            >
              {transcriptLoading ? 'Loading…' : 'Refresh'}
            </button>
          </div>
          {#if transcriptError}
            <div class="iris-tint-err rounded p-2 text-scaled-[11px]">{transcriptError}</div>
          {:else if transcriptLoading && !transcriptData}
            <div class="py-6 text-center iris-dim">Loading worker transcript…</div>
          {:else if transcriptData && !transcriptData.available}
            <div class="py-6 text-center iris-dim">
              Transcript is not yet stored for this worker.
            </div>
          {:else if transcriptData && transcriptData.messages.length > 0}
            <div class="space-y-2">
              {#each transcriptData.messages as msg, idx (msg.id ?? idx)}
                {@const body = messageText(msg)}
                {#if body.trim().length > 0}
                  <div class="iris-card-subtle rounded-lg p-2.5">
                    <div class="mb-1 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                      {msg.role}
                    </div>
                    <div class="whitespace-pre-wrap break-words text-scaled-[11.5px] leading-relaxed iris-text">
                      {body}
                    </div>
                  </div>
                {/if}
              {/each}
            </div>
          {:else}
            <div class="py-6 text-center iris-dim">No transcript messages yet.</div>
          {/if}
        </div>
      {:else}
        <div class="space-y-2">
          <div class="flex items-center justify-between">
            <span class="text-scaled-[10.5px] iris-dim">
              {#if tailData?.truncated}Showing last 16 KB (truncated){:else}Live worker output{/if}
            </span>
            <button
              type="button"
              disabled={tailLoading}
              class="iris-control px-2 py-0.5 text-scaled-[10.5px] disabled:opacity-40"
              onclick={() => void loadTail(selectedWorker)}
            >
              {tailLoading ? 'Loading…' : 'Refresh'}
            </button>
          </div>
          {#if tailError}
            <div class="iris-tint-err rounded p-2 text-scaled-[11px]">{tailError}</div>
          {:else if tailLoading && !tailData}
            <div class="py-6 text-center iris-dim">Loading live log…</div>
          {:else if tailData && tailData.available && tailData.text}
            <pre
              class="iris-card-subtle overflow-x-auto whitespace-pre-wrap break-words rounded-lg p-2.5 font-mono text-scaled-[11px] leading-relaxed iris-text"
            >{tailData.text}</pre>
          {:else}
            <div class="py-6 text-center iris-dim">
              No live tail available for this worker (try Transcript for stored history).
            </div>
          {/if}
        </div>
      {/if}
    </div>

    <!-- Steer Footer -->
    <div class="iris-hairline-t shrink-0 space-y-1.5 px-3 py-2.5">
      {#if steerNotice}
        <div
          class="rounded px-2 py-1 text-scaled-[11px] {steerNotice.tone === 'ok'
            ? 'iris-card-subtle text-emerald-400'
            : steerNotice.tone === 'warn'
              ? 'iris-tint-warn'
              : 'iris-tint-err'}"
          role="status"
        >
          {steerNotice.text}
        </div>
      {/if}
      <form
        class="flex items-center gap-1.5"
        onsubmit={(e) => {
          e.preventDefault();
          void handleSteer();
        }}
      >
        <input
          type="text"
          bind:value={steerText}
          bind:this={steerInput}
          disabled={!supported || !selectedWorker.live || steering}
          placeholder={!supported
            ? 'Steer requires native session connection'
            : !selectedWorker.live
              ? 'Worker has finished'
              : 'Send course-correction to this worker…'}
          class="iris-control min-w-0 flex-1 px-2.5 py-1.5 text-scaled-[11.5px] iris-ink placeholder:opacity-55 disabled:opacity-50"
          aria-label="Steer worker"
        />
        <button
          type="submit"
          disabled={!supported || !selectedWorker.live || steering || !steerText.trim()}
          class="iris-btn-info shrink-0 px-2.5 py-1.5 text-scaled-[11.5px] font-medium disabled:opacity-40"
        >
          {steering ? 'Sending…' : 'Steer'}
        </button>
      </form>
    </div>
  {:else}
    <!-- Roster List Header -->
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
      <div class="min-w-0">
        <div class="truncate text-scaled-[12px] font-medium iris-ink">
          {items.length > 0 ? summary.headline : 'This chat'}
        </div>
      </div>
      <div class="flex shrink-0 items-center gap-1.5">
        {#if items.length >= 2 && context.onCompareSubagents}
          <button
            type="button"
            class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
            data-rail-compare-subagents
            onclick={() => context.onCompareSubagents?.(items[0]?.subagentId, items[1]?.subagentId)}
          >
            Compare
          </button>
        {/if}
        <button
          type="button"
          class="iris-control iris-focus-ring shrink-0 px-2 py-0.5 text-scaled-[10.5px]"
          onclick={() => context.onRefreshSubagents?.()}
        >
          Refresh
        </button>
      </div>
    </div>

    <!-- Roster List Body -->
    <div class="min-h-0 flex-1 overflow-y-auto p-2.5">
      {#if items.length === 0}
        <div class="py-8 text-center text-xs leading-relaxed iris-dim">
          No delegated sub-agents in this chat yet. When {session.agentName} spawns parallel
          workers, they will stream here live.
        </div>
      {:else}
        <!-- The same compact rows as the agent pane in the chat, for a rail that covers it. -->
        <div class="flex flex-col gap-1">
          {#each items as worker (worker.subagentId)}
            <SubagentRow
              {worker}
              {nowMs}
              data-rail-subagent={worker.subagentId}
              use:menuTarget={{
                label: `Sub-agent ${subagentTitle(worker)}`,
                exclusive: true,
                items: () => workerMenu(worker),
              }}
              onclick={() => selectWorker(worker.subagentId)}
            />
          {/each}
        </div>
      {/if}
    </div>
  {/if}
</div>

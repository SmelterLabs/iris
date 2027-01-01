<script lang="ts" module>
  /** How long a request that stopped waiting stays, with its buttons off and the reason. */
  export const SETTLED_SHOWN_MS = 6000;

  /**
   * Why a request takes no answer any more, by item. Shared, because the list at the amber count
   * can stand over the one on the opening screen, and both must say the same.
   */
  const ended = $state<Record<string, string>>({});
</script>

<script lang="ts">
  /**
   * What needs the user, on every host: approvals and questions, then what failed. Shown over
   * the current chat from the amber count, and under the message box of the opening screen.
   */
  import { onDestroy, untrack, type Snippet } from 'svelte';
  import { CARD_GUARD_MS } from '../approvalExpiry';
  import { formatJobTime } from '../chatJobs';
  import { holdSecondTick, secondTick } from '../secondTick.svelte';
  import type { RunApprovalRequest } from '../types';
  import { goneNote, nextRows, type ChatTarget, type FailedItem, type WaitingItem, type WaitingRow as Row } from '../waitingList';
  import SessionStatusSymbol from './SessionStatusSymbol.svelte';
  import SidebarIcon from './SidebarIcon.svelte';
  import WaitingRow from './WaitingRow.svelte';

  interface Props {
    waiting: WaitingItem[];
    failed: FailedItem[];
    /** What Iris could not see, one sentence each. */
    notes: string[];
    /** Partial approval-coverage warning surfaced in the header when any profile failed verification. */
    coverageWarning?: string | null;
    /** Hosts that do not answer; what vanishes with a host was not necessarily answered. */
    offlineHosts: ReadonlySet<string>;
    /** Resolves to false when the request had already stopped waiting; rejects when it failed. */
    onAnswer: (chat: ChatTarget, approval: RunApprovalRequest, choice: 'once' | 'deny') => Promise<boolean>;
    /** The deadline of an approval passed. */
    onExpire: (chat: ChatTarget, approval: RunApprovalRequest) => void;
    onOpen: (target: FailedItem['target']) => void;
    /** Re-check approvals and failed jobs across hosts. */
    onRefresh?: () => void;
    /** Show a persistent Needs attention header + empty state (when opened explicitly at 0/1 items). */
    showHeader?: boolean;
    /** Classes of the surface the rows stand on. */
    surface?: string;
    /** Shown while there is nothing to list. */
    empty?: Snippet;
    /** Nothing is left to list, whichever way the last entry went. */
    onEmpty?: () => void;
  }

  let {
    waiting,
    failed,
    notes,
    coverageWarning = null,
    offlineHosts,
    onAnswer,
    onExpire,
    onOpen,
    onRefresh,
    showHeader = false,
    surface = '',
    empty,
    onEmpty,
  }: Props = $props();

  let rows = $state.raw<Row[]>(untrack(() => nextRows([], waiting)));
  /** The answer on its way, by item. */
  let sending = $state<Record<string, string>>({});
  let errors = $state<Record<string, string>>({});

  // A press meant for what stood there before the rows moved must not answer another request.
  let guardUntil = Date.now() + CARD_GUARD_MS;
  const timers = new Set<ReturnType<typeof setTimeout>>();
  onDestroy(() => timers.forEach(clearTimeout));

  function show(next: Row[]) {
    if (next.map((r) => r.item.key).join('\n') !== rows.map((r) => r.item.key).join('\n')) {
      guardUntil = Date.now() + CARD_GUARD_MS;
    }
    rows = next;
  }

  function retire(row: Row) {
    const { key, hostId } = row.item;
    ended[key] ??= goneNote(row.item, !offlineHosts.has(hostId), Date.now());
    const timer = setTimeout(() => {
      timers.delete(timer);
      show(rows.filter((r) => r.item.key !== key || !r.settled));
    }, SETTLED_SHOWN_MS);
    timers.add(timer);
  }

  $effect.pre(() => {
    const live = waiting;
    untrack(() => {
      const before = new Set(rows.filter((r) => r.settled).map((r) => r.item.key));
      const next = nextRows(rows, live);
      for (const row of next) {
        if (!row.settled) delete ended[row.item.key];
        else if (!before.has(row.item.key)) retire(row);
      }
      show(next);
    });
  });

  $effect(() => {
    if (rows.length === 0 && failed.length === 0 && !coverageWarning) untrack(() => onEmpty?.());
  });

  const clocked = $derived(waiting.some((item) => !item.stale && item.deadline !== null));
  $effect(() => {
    if (clocked) return holdSecondTick();
  });
  $effect(() => {
    const now = secondTick.now;
    for (const item of waiting) {
      // While stale or while an answer is on its way, never auto-expire locally.
      if (!item.stale && item.approval && item.deadline !== null && item.deadline <= now && !sending[item.key]) {
        const { chat, approval } = item;
        untrack(() => onExpire(chat, approval));
      }
    }
  });

  async function answer(item: WaitingItem, choice: 'once' | 'deny') {
    const { key, approval } = item;
    if (!approval || item.stale || sending[key] || ended[key] || Date.now() < guardUntil) return;
    sending[key] = choice;
    delete errors[key];
    try {
      const counted = await onAnswer(item.chat, approval, choice);
      ended[key] = counted
        ? choice === 'once' ? 'Approved once.' : 'Denied.'
        : 'This approval request already expired or was answered elsewhere. Your choice was not applied.';
    } catch (err) {
      errors[key] = err instanceof Error ? err.message : String(err);
    } finally {
      delete sending[key];
    }
  }
</script>

{#snippet noteList()}
  {#each notes as note (note)}
    <p class="flex items-start gap-1.5 text-left text-xs [overflow-wrap:anywhere] iris-muted" data-waiting-note>
      <SidebarIcon name="warning" size={13} class="mt-px shrink-0" />
      <span>{note}</span>
    </p>
  {/each}
{/snippet}

{#snippet coverageBanner()}
  {#if coverageWarning}
    <div
      class="iris-tint-warn flex items-start justify-between gap-2.5 px-4 py-2.5 text-xs"
      role="status"
      data-coverage-warning
    >
      <span class="flex min-w-0 items-start gap-1.5 [overflow-wrap:anywhere]">
        <SidebarIcon name="warning" size={13} class="mt-0.5 shrink-0" />
        <span>{coverageWarning}</span>
      </span>
      {#if onRefresh}
        <button
          type="button"
          class="iris-control shrink-0 px-2.5 py-1 text-scaled-[11px] font-medium"
          data-coverage-refresh
          onclick={onRefresh}
        >
          Refresh
        </button>
      {/if}
    </div>
  {/if}
{/snippet}

{#if rows.length > 0 || failed.length > 0 || showHeader}
  <div class={surface} data-waiting-list>
    {#if showHeader}
      <div class="iris-hairline-b flex items-center justify-between gap-2 px-4 py-2.5" data-waiting-header>
        <h2 class="text-xs font-semibold tracking-tight iris-ink">Needs attention</h2>
        {#if onRefresh}
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-scaled-[11px] font-medium"
            data-waiting-refresh
            onclick={onRefresh}
          >
            Refresh
          </button>
        {/if}
      </div>
    {/if}
    {@render coverageBanner()}
    {#if rows.length > 0}
      <h3 class="px-4 pt-3 text-xs font-medium iris-muted {coverageWarning ? 'iris-hairline-t' : ''}">Waiting for you</h3>
      <ul aria-label="Waiting for you" class="divide-y divide-[var(--glass-hairline)]">
        {#each rows as { item, settled } (item.key)}
          <WaitingRow
            {item}
            nowMs={secondTick.now}
            sending={sending[item.key] ?? null}
            settledNote={settled ? (ended[item.key] ?? '') : null}
            error={errors[item.key] ?? null}
            onAnswer={(choice) => void answer(item, choice)}
            onOpen={() => onOpen({ chat: item.chat })}
            {onRefresh}
          />
        {/each}
      </ul>
    {/if}
    {#if failed.length > 0}
      <h3 class="px-4 pt-3 text-xs font-medium iris-muted {rows.length > 0 || coverageWarning ? 'iris-hairline-t' : ''}">Failed</h3>
      <ul aria-label="Failed" class="p-1.5">
        {#each failed as item (item.key)}
          <li>
            <button
              type="button"
              class="iris-wash-hover iris-focus-ring flex w-full gap-2.5 rounded-lg px-2.5 py-2 text-left"
              title={item.reason}
              data-failed-item={item.key}
              onclick={() => onOpen(item.target)}
            >
              <span class="mt-0.5 shrink-0"><SessionStatusSymbol symbol="failed" label="Failed" /></span>
              <span class="min-w-0 flex-1">
                <span class="flex items-baseline justify-between gap-3">
                  <span class="min-w-0 text-scaled-[13px] leading-snug [overflow-wrap:anywhere]">
                    <span class="font-semibold iris-ink">{item.title}</span>
                    <span class="ml-1 text-xs iris-muted">{item.where}</span>
                  </span>
                  {#if item.at !== null}
                    <span class="shrink-0 text-xs iris-muted">{formatJobTime(new Date(item.at).toISOString(), Date.now())}</span>
                  {/if}
                </span>
                <span class="mt-0.5 line-clamp-3 text-xs [overflow-wrap:anywhere] iris-text">{item.reason}</span>
              </span>
            </button>
          </li>
        {/each}
      </ul>
    {/if}
    {#if showHeader && rows.length === 0 && failed.length === 0}
      <p class="px-4 py-6 text-center text-xs iris-muted" data-waiting-empty>
        Nothing waiting or failed right now.
      </p>
    {/if}
    {#if notes.length > 0}
      <div class="iris-hairline-t space-y-1.5 px-4 py-2.5">{@render noteList()}</div>
    {/if}
  </div>
{:else}
  {@render empty?.()}
  {#if coverageWarning}
    <div class="mx-auto mt-4 max-w-[560px] overflow-hidden rounded-xl">
      {@render coverageBanner()}
    </div>
  {/if}
  {#if notes.length > 0}
    <div class="mt-5 flex flex-col items-center gap-1.5">{@render noteList()}</div>
  {/if}
{/if}

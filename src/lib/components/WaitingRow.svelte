<script lang="ts">
  /** One approval or question that waits for the user, with the answers the list may give. */
  import { formatTimeLeft, showsCountdown } from '../approvalExpiry';
  import { formatHostAgent, type WaitingItem } from '../waitingList';
  import ApprovalText from './ApprovalText.svelte';
  import SessionStatusSymbol from './SessionStatusSymbol.svelte';

  interface Props {
    item: WaitingItem;
    nowMs: number;
    /** The answer on its way. */
    sending: string | null;
    /** Set once the request takes no answer any more: says why. */
    settledNote: string | null;
    error: string | null;
    onAnswer: (choice: 'once' | 'deny') => void;
    onOpen: () => void;
    onRefresh?: () => void;
  }

  let { item, nowMs, sending, settledNote, error, onAnswer, onOpen, onRefresh }: Props = $props();

  let commandUnread = $state(false);
  let descriptionUnread = $state(false);

  const approval = $derived(item.approval);
  const origin = $derived(formatHostAgent(item.hostName, item.agentName));
  const isStale = $derived(Boolean(item.stale) && settledNote === null);
  /** Allowing needs something to have been read, and all of it (see `ApprovalCard`). */
  const unread = $derived(
    Boolean((approval?.command && commandUnread) || (approval?.description && descriptionUnread)),
  );
  const canApprove = $derived(
    Boolean(approval?.choices.includes('once') && (approval.command || approval.description)),
  );
  const canDeny = $derived(Boolean(approval?.choices.includes('deny')));
  const off = $derived(settledNote !== null || sending !== null || isStale);
  const timeLeft = $derived(
    !isStale && settledNote === null && item.deadline !== null && item.deadline > nowMs && (!approval || showsCountdown(approval))
      ? formatTimeLeft(item.deadline - nowMs)
      : null,
  );

  const BUTTON = 'iris-btn-plain-off px-3 py-1.5 text-xs pointer-coarse:min-h-11';
</script>

<li
  class="flex gap-2.5 px-4 py-3"
  data-waiting-item={item.key}
  data-settled={settledNote !== null}
  data-stale={isStale ? 'true' : undefined}
>
  <span class="mt-0.5 shrink-0" class:opacity-75={settledNote !== null || isStale}>
    <SessionStatusSymbol symbol="approval" label={item.kind === 'question' ? 'Question' : 'Approval needed'} />
  </span>
  <div class="min-w-0 flex-1">
    <div class="flex items-baseline justify-between gap-3">
      <div class="min-w-0">
        <p class="min-w-0 text-scaled-[13px] leading-snug [overflow-wrap:anywhere]">
          <span class="font-semibold iris-ink">{item.title}</span>
        </p>
        {#if origin || item.projectName}
          <p class="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs leading-snug [overflow-wrap:anywhere]">
            {#if origin}
              <span class="font-medium iris-text" data-waiting-origin>{origin}</span>
            {/if}
            {#if origin && item.projectName}
              <span class="iris-dim" aria-hidden="true">·</span>
            {/if}
            {#if item.projectName}
              <span class="iris-muted">{item.projectName}</span>
            {/if}
          </p>
        {/if}
      </div>
      {#if timeLeft}
        <span
          class="shrink-0 font-mono text-xs font-medium tabular-nums iris-warn-ink"
          title="The agent goes on without an answer if nobody gives one in time."
          data-time-left>{timeLeft}</span
        >
      {/if}
    </div>

    {#if isStale}
      <div
        class="iris-tint-warn mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs"
        data-stale-state
        title={item.staleDetail ?? undefined}
      >
        <span class="font-medium">Couldn't verify — Refresh to check whether this still waits.</span>
        {#if onRefresh}
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-scaled-[11px] font-medium"
            data-stale-refresh
            onclick={onRefresh}
          >
            Refresh
          </button>
        {/if}
      </div>
    {/if}

    {#if approval?.command}
      <div
        class="mt-2 rounded-lg px-3 py-2"
        style="background: var(--glass-code-bg); box-shadow: inset 0 0 0 1px var(--glass-hairline);"
      >
        <ApprovalText text={approval.command} command bind:unread={commandUnread} />
      </div>
    {/if}
    {#if approval?.description}
      <div class="mt-2"><ApprovalText text={approval.description} bind:unread={descriptionUnread} /></div>
    {/if}
    {#if item.question}
      <div class="mt-2"><ApprovalText text={item.question.question} /></div>
    {:else if !approval?.command && !approval?.description}
      <p class="mt-2 text-xs iris-muted">Open the chat to see what it asks for.</p>
    {/if}

    {#if canApprove && unread && !off}
      <p class="mt-2.5 text-right text-xs font-medium iris-warn-ink" data-approval-unread>Scroll the text above to its end to approve.</p>
    {/if}
    <div class="mt-2.5 flex flex-wrap items-center justify-end gap-2">
      {#if canDeny}
        <button type="button" class="iris-btn-danger mr-auto {BUTTON}" disabled={off} onclick={() => onAnswer('deny')}>
          {sending === 'deny' ? 'Sending…' : 'Deny'}
        </button>
      {/if}
      {#if item.more > 0 && settledNote === null}
        <span class="text-scaled-[11px] iris-muted">{item.more} more in this chat</span>
      {/if}
      <button type="button" class="iris-control {BUTTON}" onclick={onOpen}>Open chat</button>
      {#if canApprove}
        <button
          type="button"
          class="iris-btn-warn-solid {BUTTON}"
          disabled={off || unread}
          onclick={() => onAnswer('once')}
        >
          {sending === 'once' ? 'Sending…' : 'Approve Once'}
        </button>
      {/if}
    </div>
    <p class="text-xs [overflow-wrap:anywhere]" role="status">
      {#if settledNote}<span class="mt-2 block iris-muted" data-settled-note>{settledNote}</span>
      {:else if error}<span class="mt-2 block" style="color: var(--err-ink)" data-answer-error>{error}</span>{/if}
    </p>
  </div>
</li>

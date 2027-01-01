<script lang="ts">
  import { tick } from 'svelte';
  import type { RunApprovalExpiry, RunApprovalRequest } from '../types';
  import { approvalLabel } from '../approvalText';
  import { approvalScopeNotes, type WideApprovalChoice } from '../approvalScope';
  import { approvalSummary } from '../approvalSummary';
  import { viewport } from '../compactViewport.svelte';
  import ApprovalText from './ApprovalText.svelte';
  import {
    CARD_GUARD_MS,
    approvalDeadline,
    expiredApprovalCopy,
    formatTimeLeft,
    showsCountdown,
  } from '../approvalExpiry';

  interface Props {
    /** The request this card is for. Mount a new card for each request, never swap it. */
    approval: RunApprovalRequest;
    submitting: boolean;
    /** How many further requests wait behind this one. */
    waiting?: number;
    /** The chat shows the agent's reasoning, so the card may quote it. */
    reasoningShown?: boolean;
    /** A sub-agent works, and the request may be its own: the chat's agent is not quoted. */
    mayBeSubagent?: boolean;
    /** Pixels the card may grow by to show more of a long request. */
    room?: () => number;
    /** `hostName › agentName` shown at decision time when multiple hosts are configured. */
    origin?: string | null;
    /** True when the approval's host could not be re-verified on the last refresh. */
    stale?: boolean;
    /** Optional error detail explaining why verification failed. */
    staleDetail?: string | null;
    /** Re-check whether a stale approval still waits. */
    onRefresh?: () => void;
    /** Answers `approval`, the request the buttons were drawn for. */
    onRespond: (approval: RunApprovalRequest, choice: string) => Promise<void>;
    /** Called once when the deadline passes while the card is on screen. */
    onExpire?: () => void;
    /** Removes the card once it no longer takes an answer. */
    onDismiss?: () => void;
  }

  let {
    approval,
    submitting,
    waiting = 0,
    reasoningShown = false,
    mayBeSubagent = false,
    room = () => 0,
    origin = null,
    stale = false,
    staleDetail = null,
    onRefresh,
    onRespond,
    onExpire,
    onDismiss,
  }: Props = $props();

  const shownAt = Date.now();
  /** When the allow buttons took the place of "Show the rest". */
  let allowShownAt = shownAt;
  let commandUnread = $state(false);
  let descriptionUnread = $state(false);
  let commandLines = $state(0);
  let descriptionLines = $state(0);
  let commandText = $state<ReturnType<typeof ApprovalText> | null>(null);
  let descriptionText = $state<ReturnType<typeof ApprovalText> | null>(null);
  let actionsEl = $state<HTMLElement | null>(null);
  /**
   * Part of what is asked was never on screen. The description counts as much as the command:
   * for a scheduled job the gateway puts the script in it and only a label in the command.
   */
  const unread = $derived(
    Boolean((approval.command && commandUnread) || (approval.description && descriptionUnread)),
  );

  const unreadLines = $derived(
    (approval.command ? commandLines : 0) + (approval.description ? descriptionLines : 0),
  );
  const showRestLabel = $derived(`Show the rest (${unreadLines} ${unreadLines === 1 ? 'line' : 'lines'})`);
  /** Something was unread on this card: its end is then announced. */
  let hadUnread = $state(false);

  // The allow buttons appear where "Show the rest" was: a double click there must not allow.
  // Before the update, so that no click falls between the new buttons and the guard.
  $effect.pre(() => {
    if (unread) hadUnread = true;
    else allowShownAt = Date.now();
  });

  /** Opens the first text, as they stand on the card, that was not read to its end. */
  async function showRest() {
    const first = summary ? commandUnread : !descriptionUnread;
    const next = first ? commandText : descriptionText;
    const focused = actionsEl?.contains(document.activeElement);
    next?.showRest(room());
    await tick();
    await tick();
    // The button that had the focus is gone: keep the place, without landing on an allow button.
    if (focused && !unread) actionsEl?.focus();
  }

  /** Only a refusal can be given without having seen all of what is asked. */
  function canAnswer(choice: string): boolean {
    return choice === 'deny' || !unread;
  }

  const summary = $derived(approvalSummary(approval));
  /** The agent's own words, what they are, or that there are none; null when that is not known. */
  const said = $derived.by((): { label: string; text: string | null } | null => {
    const words = mayBeSubagent ? null : approval.agentSaid;
    if (!words) return null;
    if (words.reply) return { label: 'What the agent said', text: words.reply };
    if (!words.reasoning) return { label: 'The agent gave no reason', text: null };
    return reasoningShown ? { label: 'What the agent was thinking', text: words.reasoning } : null;
  });

  const cardId = $props.id();
  const restHintId = `${cardId}-rest`;

  let copied = $state(false);
  let activeChoice = $state<string | null>(null);
  let now = $state(Date.now());

  const deadline = $derived(approvalDeadline(approval));
  const pastDeadline = $derived(deadline !== null && now >= deadline);
  /**
   * Set by the run (the agent moved on, a refused answer) or by the clock. While an answer is
   * on its way the clock waits: the gateway's reply says whether it still counted.
   */
  const expiry = $derived<RunApprovalExpiry | null>(
    approval.expired ??
      (!stale && pastDeadline && !submitting && deadline !== null ? { reason: 'timeout', at: deadline } : null),
  );
  const copy = $derived(expiry ? expiredApprovalCopy(approval, expiry) : null);
  const scopeNotes = $derived(expiry ? [] : approvalScopeNotes(approval));

  function scopeId(choice: WideApprovalChoice): string {
    return `${cardId}-scope-${choice}`;
  }

  function scopeIdForChoice(choice: string): string | undefined {
    if (choice !== 'session' && choice !== 'always') return undefined;
    return scopeNotes.some((note) => note.choice === choice) ? scopeId(choice) : undefined;
  }
  const countdown = $derived(
    !stale && !expiry && deadline !== null && showsCountdown(approval) ? formatTimeLeft(deadline - now) : null,
  );
  const lastMinute = $derived(deadline !== null && deadline - now <= 60_000);
  /** The clock runs only while a live card has a deadline; nothing ticks otherwise. */
  const ticking = $derived(!stale && deadline !== null && !approval.expired && !pastDeadline);

  $effect(() => {
    if (!ticking) return;
    now = Date.now();
    const timer = setInterval(() => {
      now = Date.now();
    }, 1000);
    return () => clearInterval(timer);
  });

  let reportedFor: string | null | undefined;
  $effect(() => {
    if (stale || !pastDeadline || approval.expired || submitting) return;
    const key = approval.requestId ?? `${approval.runId}:${deadline}`;
    if (reportedFor === key) return;
    reportedFor = key;
    onExpire?.();
  });

  function labelForChoice(choice: string): string {
    switch (choice) {
      case 'once':
        return 'Approve Once';
      case 'session':
        return 'Allow Session';
      case 'always':
        return 'Always Allow';
      case 'deny':
        return 'Deny';
      default:
        return approvalLabel(choice);
    }
  }

  function buttonStyle(choice: string): string {
    if (choice === 'deny') {
      return 'iris-btn-danger';
    }
    if (choice === 'once') {
      return 'iris-btn-warn-solid';
    }
    if (choice === 'always') {
      return 'iris-btn-quiet';
    }
    return 'iris-btn-warn';
  }

  /**
   * Put Deny on the far left, secondary allow scopes in the middle, and Approve Once as primary
   * on the right. On a phone Approve Once stands beside Deny and the wider scopes come after.
   */
  const orderedChoices = $derived.by(() => {
    const rank = (c: string) => {
      if (c === 'deny') return 0;
      if (c === 'always') return 1;
      if (c === 'session') return 2;
      if (c === 'once') return viewport.compact ? 0.5 : 3;
      return 2;
    };
    return [...approval.choices].sort((a, b) => rank(a) - rank(b));
  });
  /** While part of the request is unread, one button to read on stands for every allow choice. */
  const shownChoices = $derived(orderedChoices.filter((choice) => canAnswer(choice)));

  async function handleClick(choice: string) {
    if (stale || expiry || !canAnswer(choice) || Date.now() - shownAt < CARD_GUARD_MS) return;
    if (choice !== 'deny' && Date.now() - allowShownAt < CARD_GUARD_MS) return;
    activeChoice = choice;
    try {
      await onRespond(approval, choice);
    } finally {
      activeChoice = null;
    }
  }

  async function copyCommand() {
    if (!approval.command) return;
    try {
      await navigator.clipboard.writeText(approval.command);
      copied = true;
      setTimeout(() => (copied = false), 1400);
    } catch {
      // Clipboard unavailable
    }
  }
</script>

{#snippet timeLeft()}
  <span
    class="iris-pill inline-flex shrink-0 items-center gap-1 px-2 py-0.5 font-mono text-scaled-[11px] tabular-nums {lastMinute
      ? 'iris-warn-ink'
      : 'iris-muted'}"
    title="The agent goes on without this action if nobody answers in time."
  >
    <svg viewBox="0 0 16 16" class="h-3 w-3 shrink-0" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
      <circle cx="8" cy="8" r="6.25" />
      <path d="M8 4.75V8l2.25 1.5" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
    <span data-approval-countdown>{countdown}</span>
  </span>
{/snippet}

{#snippet description(look: 'plain' | 'quiet')}
  {#if approval.description}
    <div class="mt-2">
      {#key approval.description}
        <ApprovalText
          bind:this={descriptionText}
          text={approval.description}
          {look}
          bind:unread={descriptionUnread}
          bind:unreadLines={descriptionLines}
        />
      {/key}
    </div>
  {/if}
{/snippet}

<div
  class="iris-approval-card mb-2.5 overflow-hidden px-4 py-3"
  class:iris-approval-card-expired={Boolean(expiry)}
  role="region"
  aria-label={copy ? copy.title : 'Approval required'}
  data-approval-state={expiry ? 'expired' : 'active'}
>
  <!-- Header -->
  <div class="flex items-center justify-between gap-2">
    <div class="flex min-w-0 items-center gap-2">
      <span
        class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md"
        style={expiry
          ? 'background: var(--glass-hairline); color: var(--text-dim);'
          : 'background: var(--warn-soft); color: var(--warn-ink);'}
        aria-hidden="true"
      >
        {#if expiry}
          <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.5">
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 4.75V8l2.25 1.5" stroke-linecap="round" stroke-linejoin="round" />
          </svg>
        {:else}
          <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.5">
            <path d="M8 1.75 13 3.75v4.1c0 3.05-2.1 5.45-5 6.4-2.9-.95-5-3.35-5-6.4v-4.1l5-2Z" stroke-linejoin="round" />
            <path d="M8 5.4v3.1" stroke-linecap="round" />
            <circle cx="8" cy="10.75" r="0.65" fill="currentColor" stroke="none" />
          </svg>
        {/if}
      </span>
      <span class="text-xs font-semibold tracking-tight {expiry ? 'iris-muted' : 'iris-ink'}" data-approval-title>
        {copy ? copy.title : 'Approval required'}
      </span>
      {#if origin}
        <span
          class="iris-pill max-w-full truncate px-2 py-0.5 text-scaled-[10.5px] font-medium iris-text"
          title={origin}
          data-approval-origin
        >
          {origin}
        </span>
      {/if}
      {#if approval.tool}
        <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10px] iris-muted">
          {approvalLabel(approval.tool)}
        </span>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-2">
      {#if waiting > 0 && !expiry}
        <span class="iris-pill px-2 py-0.5 text-scaled-[11px] iris-muted" data-approval-waiting>{waiting} more waiting</span>
      {/if}
      {#if countdown && !viewport.compact}{@render timeLeft()}{/if}
      {#if approval.reason && !expiry}
        <span class="iris-tint-warn shrink-0 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium">
          {approvalLabel(approval.reason)}
        </span>
      {/if}
    </div>
  </div>

  <!-- What is asked: read from the request, else the gateway's own description. -->
  {#if stale && !expiry}
    <div
      class="iris-tint-warn mt-2 flex flex-wrap items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-xs"
      role="status"
      data-approval-stale
      title={staleDetail ?? undefined}
    >
      <span class="font-medium">Couldn't verify — Refresh to check whether this still waits.</span>
      {#if onRefresh}
        <button
          type="button"
          class="iris-control px-2.5 py-0.5 text-scaled-[11px] font-medium"
          data-approval-stale-refresh
          onclick={onRefresh}
        >
          Refresh
        </button>
      {/if}
    </div>
  {/if}
  {#if copy}
    <p class="mt-2 text-xs leading-relaxed iris-muted" data-approval-expired-detail>{copy.detail}</p>
  {:else if summary}
    <div class="mt-2" data-approval-summary>
      {#key summary}
        <ApprovalText text={summary} look="summary" />
      {/key}
    </div>
  {:else}
    {@render description('plain')}
  {/if}

  <!-- The agent's own words: a claim, set apart from what the card knows. -->
  {#if said && !expiry}
    <div class="mt-2 border-l-2 pl-2.5" style="border-color: var(--glass-hairline);" data-approval-said>
      {#if said.text}
        {#key said.text}
          <ApprovalText text={said.text} label={said.label} look="quote" />
        {/key}
      {:else}
        <p class="text-scaled-[11px] iris-dim">{said.label}</p>
      {/if}
    </div>
  {/if}

  <!-- Command / Target -->
  {#if approval.command}
    <div
      class="mt-2.5 flex items-start justify-between gap-2 rounded-lg px-3 py-2"
      class:opacity-70={Boolean(expiry)}
      style="background: var(--glass-code-bg); box-shadow: inset 0 0 0 1px var(--glass-hairline);"
    >
      {#key approval.command}
        <ApprovalText
          bind:this={commandText}
          text={approval.command}
          command
          bind:unread={commandUnread}
          bind:unreadLines={commandLines}
        />
      {/key}
      <button
        type="button"
        class="iris-tap iris-wash-hover shrink-0 rounded px-1.5 py-0.5 text-scaled-[10px] iris-dim compact:text-xs"
        onclick={copyCommand}
        title="Copy command"
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  {/if}

  {#if summary && !copy}
    {@render description('quiet')}
  {/if}

  <!-- Why the gateway asked -->
  {#if approval.why && !expiry}
    <div class="mt-2 flex items-baseline gap-1.5 text-xs" data-approval-why>
      <span class="shrink-0 font-medium iris-text">Why you are asked</span>
      {#key approval.why}
        <ApprovalText text={approval.why} />
      {/key}
    </div>
  {/if}

  <!-- On a phone a tall card scrolls with its end in view, so the time left stands there. -->
  {#if !expiry && (unread || (countdown && viewport.compact && !viewport.short))}
    <div class="mt-3 flex items-center justify-between gap-2">
      {#if countdown && viewport.compact}{@render timeLeft()}{/if}
      {#if orderedChoices.some((choice) => !canAnswer(choice))}
        <p id={restHintId} class="ml-auto text-right text-xs font-medium iris-warn-ink" data-approval-unread>Scroll the text above to its end to approve.</p>
      {/if}
    </div>
  {/if}

  <!-- How far the wider choices reach (shown only for choices offered on this card). -->
  {#if scopeNotes.length > 0}
    <ul
      class="text-scaled-[11px] leading-snug iris-muted {viewport.short
        ? 'mt-2 flex flex-wrap items-baseline gap-x-3 gap-y-0.5'
        : 'mt-2.5 space-y-0.5'}"
      aria-label="Permission scope"
      data-approval-scope
    >
      {#each scopeNotes as note (note.choice)}
        <li id={scopeId(note.choice)} data-approval-scope-choice={note.choice}>
          <span class="font-medium iris-text">{note.label}:</span>{' '}{note.detail}
        </li>
      {/each}
    </ul>
  {/if}

  <!-- Actions -->
  <!-- On a phone held upright: Deny and Approve Once share the first line, the wider scopes the
       second. A phone on its side has the width for one line, and no height for two. -->
  <div
    bind:this={actionsEl}
    tabindex="-1"
    role="group"
    aria-label="Your answer"
    class="{viewport.short ? 'mt-2' : 'mt-3'} gap-2 focus:outline-none {expiry
      ? 'flex justify-end'
      : 'flex flex-wrap items-center justify-end max-md:grid max-md:grid-cols-[3fr_5fr]'}"
    data-approval-actions
  >
    {#if expiry}
      <button
        type="button"
        class="iris-btn-quiet px-3.5 py-1.5 text-xs"
        onclick={() => onDismiss?.()}
      >
        Dismiss
      </button>
    {:else}
      <!-- On its side a phone has no height for a line more, but width in this one. -->
      {#if countdown && viewport.short && !unread}{@render timeLeft()}{/if}
      {#each shownChoices as choice (choice)}
        <button
          type="button"
          disabled={submitting || stale}
          aria-describedby={scopeIdForChoice(choice)}
          class="px-3.5 py-1.5 text-xs disabled:opacity-50 compact:flex-1 compact:px-2 compact:text-sm max-md:last:odd:col-span-2 {choice === 'deny' || choice === 'once'
            ? 'compact:min-h-12.5'
            : 'compact:min-h-11'} {choice === 'deny' ? 'mr-auto compact:mr-0' : ''} {buttonStyle(choice)}"
          onclick={() => void handleClick(choice)}
        >
          {submitting && activeChoice === choice ? 'Sending…' : labelForChoice(choice)}
        </button>
      {/each}
      {#if unread && orderedChoices.some((choice) => choice !== 'deny')}
        <button
          type="button"
          class="iris-btn-warn px-3.5 py-1.5 text-xs compact:min-h-12.5 compact:flex-1 compact:px-2 compact:text-sm"
          aria-describedby={restHintId}
          onclick={() => void showRest()}
          data-approval-show-rest
        >
          {showRestLabel}
        </button>
      {/if}
    {/if}
  </div>
  <p class="sr-only" role="status" data-approval-read-status>
    {hadUnread && !unread && !expiry ? 'You have seen the whole request. You can now approve it.' : ''}
  </p>
</div>

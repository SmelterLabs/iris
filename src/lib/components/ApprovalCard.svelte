<script lang="ts">
  import type { RunApprovalExpiry, RunApprovalRequest } from '../types';
  import {
    approvalDeadline,
    expiredApprovalCopy,
    formatTimeLeft,
    showsCountdown,
  } from '../approvalExpiry';

  interface Props {
    approval: RunApprovalRequest;
    submitting: boolean;
    onRespond: (choice: string) => Promise<void>;
    /** Called once when the deadline passes while the card is on screen. */
    onExpire?: () => void;
    /** Removes the card once it no longer takes an answer. */
    onDismiss?: () => void;
  }

  let { approval, submitting, onRespond, onExpire, onDismiss }: Props = $props();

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
      (pastDeadline && !submitting && deadline !== null ? { reason: 'timeout', at: deadline } : null),
  );
  const copy = $derived(expiry ? expiredApprovalCopy(approval, expiry) : null);
  const countdown = $derived(
    !expiry && deadline !== null && showsCountdown(approval) ? formatTimeLeft(deadline - now) : null,
  );
  const lastMinute = $derived(deadline !== null && deadline - now <= 60_000);
  /** The clock runs only while a live card has a deadline; nothing ticks otherwise. */
  const ticking = $derived(deadline !== null && !approval.expired && !pastDeadline);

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
    if (!pastDeadline || approval.expired || submitting) return;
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
        return choice;
    }
  }

  function buttonStyle(choice: string): string {
    if (choice === 'deny') {
      return 'iris-btn-danger';
    }
    if (choice === 'once') {
      return 'iris-btn-warn-solid';
    }
    return 'iris-btn-warn';
  }

  /** Put Deny on the left, secondary allow scopes in the middle, and Approve Once as primary on the right. */
  const orderedChoices = $derived.by(() => {
    const rank = (c: string) => {
      if (c === 'deny') return 0;
      if (c === 'always') return 1;
      if (c === 'session') return 2;
      if (c === 'once') return 3;
      return 2;
    };
    return [...approval.choices].sort((a, b) => rank(a) - rank(b));
  });

  async function handleClick(choice: string) {
    if (expiry) return;
    activeChoice = choice;
    try {
      await onRespond(choice);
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
      {#if approval.tool}
        <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10px] iris-muted">
          {approval.tool}
        </span>
      {/if}
    </div>
    <div class="flex shrink-0 items-center gap-2">
      {#if countdown}
        <span
          class="iris-pill inline-flex items-center gap-1 px-2 py-0.5 font-mono text-scaled-[11px] tabular-nums {lastMinute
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
      {/if}
      {#if approval.reason && !expiry}
        <span class="iris-tint-warn shrink-0 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium">
          {approval.reason}
        </span>
      {/if}
    </div>
  </div>

  <!-- Description -->
  {#if copy}
    <p class="mt-2 text-xs leading-relaxed iris-muted" data-approval-expired-detail>{copy.detail}</p>
  {:else if approval.description}
    <p class="mt-2 text-xs leading-relaxed iris-muted">
      {approval.description}
    </p>
  {/if}

  <!-- Command / Target -->
  {#if approval.command}
    <div
      class="mt-2.5 flex items-start justify-between gap-2 rounded-lg px-3 py-2"
      class:opacity-70={Boolean(expiry)}
      style="background: var(--glass-code-bg); box-shadow: inset 0 0 0 1px var(--glass-hairline);"
    >
      <pre class="min-w-0 flex-1 max-h-28 overflow-auto font-mono text-scaled-[11px] leading-relaxed whitespace-pre-wrap break-all iris-ink">{approval.command}</pre>
      <button
        type="button"
        class="iris-wash-hover shrink-0 rounded px-1.5 py-0.5 text-[10px] iris-dim"
        onclick={copyCommand}
        title="Copy command"
      >
        {copied ? 'Copied' : 'Copy'}
      </button>
    </div>
  {/if}

  <!-- Actions -->
  <div class="mt-3 flex flex-wrap items-center justify-end gap-2">
    {#if expiry}
      <button
        type="button"
        class="iris-btn-quiet px-3.5 py-1.5 text-xs"
        onclick={() => onDismiss?.()}
      >
        Dismiss
      </button>
    {:else}
      {#each orderedChoices as choice (choice)}
        <button
          type="button"
          disabled={submitting}
          class="px-3.5 py-1.5 text-xs disabled:opacity-50 {buttonStyle(choice)}"
          onclick={() => void handleClick(choice)}
        >
          {submitting && activeChoice === choice ? 'Sending…' : labelForChoice(choice)}
        </button>
      {/each}
    {/if}
  </div>
</div>

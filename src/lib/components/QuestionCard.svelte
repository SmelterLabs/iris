<script lang="ts">
  import { CARD_GUARD_MS } from '../approvalExpiry';
  import type { RunQuestion } from '../types';

  interface Props {
    question: RunQuestion;
    submitting: boolean;
    /** Answers `question`, the one on the card; an empty answer skips it. */
    onAnswer: (question: RunQuestion, answer: string) => Promise<void>;
  }

  let { question, submitting, onAnswer }: Props = $props();

  let typed = $state('');
  let picked = $state<string[]>([]);
  let sentChoice = $state<string | null>(null);
  let shownAt = Date.now();

  // A new question starts with nothing typed or picked.
  $effect(() => {
    const _id = question.requestId;
    shownAt = Date.now();
    typed = '';
    picked = [];
    sentChoice = null;
  });

  const waitNote = $derived.by(() => {
    const seconds = question.timeoutSec;
    if (!seconds) return null;
    if (seconds < 90) return `The agent waits ${Math.round(seconds)} seconds for an answer, then goes on without one.`;
    return `The agent waits about ${Math.round(seconds / 60)} minutes for an answer, then goes on without one.`;
  });

  /** Several picked answers and typed text go out as one answer, one per line. */
  const combined = $derived([...picked, typed.trim()].filter((part) => part.length > 0).join('\n'));

  async function send(answer: string, choice: string | null = null) {
    if (submitting || Date.now() - shownAt < CARD_GUARD_MS) return;
    sentChoice = choice;
    try {
      await onAnswer(question, answer);
    } finally {
      sentChoice = null;
    }
  }

  function toggle(choice: string) {
    picked = picked.includes(choice) ? picked.filter((c) => c !== choice) : [...picked, choice];
  }

  function handleKeydown(event: KeyboardEvent) {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) {
      event.preventDefault();
      if (combined) void send(combined);
    }
  }
</script>

<div class="iris-approval-card mb-2.5 overflow-hidden px-4 py-3" data-question-card role="region" aria-label="The agent asks a question">
  <div class="flex items-center gap-2">
    <span
      class="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md"
      style="background: var(--warn-soft); color: var(--warn-ink);"
      aria-hidden="true"
    >
      <svg viewBox="0 0 16 16" class="h-3.5 w-3.5" fill="none" stroke="currentColor" stroke-width="1.5">
        <circle cx="8" cy="8" r="6.25" />
        <path d="M6.3 6.4a1.8 1.8 0 1 1 2.6 1.6c-.6.3-.9.7-.9 1.3" stroke-linecap="round" />
        <circle cx="8" cy="11.4" r="0.65" fill="currentColor" stroke="none" />
      </svg>
    </span>
    <span class="text-xs font-semibold tracking-tight iris-ink">The agent has a question</span>
  </div>

  <p class="mt-2 whitespace-pre-wrap text-scaled-[13px] leading-relaxed iris-ink" data-question-text>{question.question}</p>

  {#if question.choices.length > 0}
    <div class="mt-2.5 flex flex-wrap gap-2" data-question-choices>
      {#each question.choices as choice (choice)}
        {#if question.multiSelect}
          <button
            type="button"
            disabled={submitting}
            aria-pressed={picked.includes(choice)}
            class="px-3 py-1.5 text-left text-xs disabled:opacity-50 {picked.includes(choice) ? 'iris-btn-warn-solid' : 'iris-btn-warn'}"
            onclick={() => toggle(choice)}
          >
            {choice}
          </button>
        {:else}
          <button
            type="button"
            disabled={submitting}
            class="iris-btn-warn px-3 py-1.5 text-left text-xs disabled:opacity-50"
            onclick={() => void send(choice, choice)}
          >
            {submitting && sentChoice === choice ? 'Sending…' : choice}
          </button>
        {/if}
      {/each}
    </div>
  {/if}

  <textarea
    class="iris-input mt-2.5 block min-h-[34px] w-full resize-y px-2.5 py-2 text-xs disabled:opacity-50"
    rows="1"
    placeholder={question.choices.length > 0 ? 'Or type your own answer' : 'Type your answer'}
    aria-label="Your answer"
    disabled={submitting}
    bind:value={typed}
    onkeydown={handleKeydown}
  ></textarea>

  {#if waitNote}
    <p class="mt-1.5 text-scaled-[10.5px] leading-snug iris-dim">{waitNote}</p>
  {/if}

  <div class="mt-2 flex items-center justify-end gap-2">
    <button
      type="button"
      class="iris-wash-hover shrink-0 rounded px-2 py-1 text-scaled-[11px] iris-muted disabled:opacity-50"
      title="Let the agent go on without an answer"
      disabled={submitting}
      onclick={() => void send('', '')}
    >
      Skip
    </button>
    <button
      type="button"
      class="iris-btn-warn-solid shrink-0 px-3.5 py-1.5 text-xs disabled:opacity-50"
      disabled={submitting || !combined}
      onclick={() => void send(combined)}
    >
      {submitting && sentChoice === null ? 'Sending…' : 'Answer'}
    </button>
  </div>
</div>
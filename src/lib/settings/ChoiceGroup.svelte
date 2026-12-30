<script lang="ts" generics="T extends string">
  /**
   * Joined buttons for two to four mutually exclusive choices; picking one applies it at once.
   * Supports roving focus with Left/Right/Up/Down arrows, Home and End.
   */
  interface Choice {
    value: T;
    label: string;
    title?: string;
  }

  interface Props {
    label: string;
    value: T;
    choices: readonly Choice[];
    disabled?: boolean;
    onChange: (value: T) => void;
  }

  let { label, value, choices, disabled = false, onChange }: Props = $props();

  function select(next: Choice, group?: HTMLElement | null) {
    if (disabled || next.value === value) return;
    onChange(next.value);
    if (group) {
      queueMicrotask(() => {
        group.querySelector<HTMLElement>(`[data-choice="${next.value}"]`)?.focus();
      });
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (disabled || choices.length === 0) return;
    let targetIndex: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      const index = Math.max(0, choices.findIndex((choice) => choice.value === value));
      targetIndex = (index + 1) % choices.length;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      const index = Math.max(0, choices.findIndex((choice) => choice.value === value));
      targetIndex = (index - 1 + choices.length) % choices.length;
    } else if (e.key === 'Home') {
      targetIndex = 0;
    } else if (e.key === 'End') {
      targetIndex = choices.length - 1;
    }
    if (targetIndex === null) return;
    e.preventDefault();
    const next = choices[targetIndex];
    const group = e.currentTarget as HTMLElement;
    if (next.value === value) {
      group.querySelector<HTMLElement>(`[data-choice="${next.value}"]`)?.focus();
      return;
    }
    select(next, group);
  }
</script>

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  role="radiogroup"
  aria-label={label}
  aria-disabled={disabled ? 'true' : undefined}
  class="iris-segmented"
  onkeydown={handleKeydown}
>
  {#each choices as choice, i (choice.value)}
    {@const selected = choice.value === value}
    <button
      type="button"
      role="radio"
      aria-checked={selected}
      tabindex={selected || (!choices.some((c) => c.value === value) && i === 0) ? 0 : -1}
      data-choice={choice.value}
      title={choice.title}
      {disabled}
      class="iris-segmented-btn"
      onclick={() => select(choice)}
    >
      {choice.label}
    </button>
  {/each}
</div>

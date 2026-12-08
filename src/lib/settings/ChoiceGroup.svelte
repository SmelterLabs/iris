<script lang="ts" generics="T extends string">
  /** A row of mutually exclusive choices; picking one applies it at once. */
  interface Choice {
    value: T;
    label: string;
    title?: string;
  }

  interface Props {
    label: string;
    value: T;
    choices: readonly Choice[];
    onChange: (value: T) => void;
  }

  let { label, value, choices, onChange }: Props = $props();

  function handleKeydown(e: KeyboardEvent) {
    const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (step === 0) return;
    e.preventDefault();
    const index = choices.findIndex((choice) => choice.value === value);
    const next = choices[(index + step + choices.length) % choices.length];
    onChange(next.value);
    const group = e.currentTarget as HTMLElement;
    queueMicrotask(() => {
      group.querySelector<HTMLElement>(`[data-choice="${next.value}"]`)?.focus();
    });
  }
</script>

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div role="radiogroup" aria-label={label} class="flex flex-wrap gap-1" onkeydown={handleKeydown}>
  {#each choices as choice (choice.value)}
    <button
      type="button"
      role="radio"
      aria-checked={choice.value === value}
      tabindex={choice.value === value ? 0 : -1}
      data-choice={choice.value}
      title={choice.title}
      class="px-3 py-1.5 text-xs {choice.value === value ? 'iris-control-active font-medium' : 'iris-control'}"
      onclick={() => onChange(choice.value)}
    >
      {choice.label}
    </button>
  {/each}
</div>

<script lang="ts">
  import { THEME_OPTIONS, type ThemeChoice } from '../theme.svelte';

  /**
   * Visual theme cards for Settings → Appearance (`System`, `Dusk`, `Morning`).
   * Behaves as an accessible radio group with roving tabindex and arrow-key navigation.
   */
  interface Props {
    value: ThemeChoice;
    onChange: (next: ThemeChoice) => void;
  }

  let { value, onChange }: Props = $props();

  let groupEl = $state<HTMLDivElement | null>(null);

  const selectedIndex = $derived(
    Math.max(
      0,
      THEME_OPTIONS.findIndex((option) => option.id === value),
    ),
  );

  function selectAt(index: number) {
    const option = THEME_OPTIONS[index];
    if (!option) return;
    if (option.id !== value) onChange(option.id);
    groupEl?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[index]?.focus();
  }

  function handleKeydown(e: KeyboardEvent) {
    const len = THEME_OPTIONS.length;
    if (len === 0) return;
    let next: number | null = null;
    if (e.key === 'ArrowRight' || e.key === 'ArrowDown') {
      next = (selectedIndex + 1) % len;
    } else if (e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
      next = (selectedIndex - 1 + len) % len;
    } else if (e.key === 'Home') {
      next = 0;
    } else if (e.key === 'End') {
      next = len - 1;
    }
    if (next === null) return;
    e.preventDefault();
    selectAt(next);
  }
</script>

<!-- svelte-ignore a11y_interactive_supports_focus -->
<div
  bind:this={groupEl}
  role="radiogroup"
  aria-label="Theme"
  class="iris-theme-cards"
  data-theme-picker
  onkeydown={handleKeydown}
>
  {#each THEME_OPTIONS as option, i (option.id)}
    {@const checked = option.id === value}
    <button
      type="button"
      role="radio"
      aria-checked={checked}
      tabindex={i === selectedIndex ? 0 : -1}
      title={option.description}
      data-choice={option.id}
      data-theme-choice={option.id}
      class="iris-theme-card"
      onclick={() => {
        if (!checked) onChange(option.id);
      }}
    >
      <span
        class="iris-theme-thumb iris-theme-thumb-{option.id}"
        aria-hidden="true"
      ></span>
      <span>{option.label}</span>
    </button>
  {/each}
</div>

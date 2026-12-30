<script lang="ts">
  import type { Snippet } from 'svelte';

  /**
   * One titled settings card: a short heading above an `.iris-card`, with thin horizontal
   * lines between its direct child rows.
   */
  interface Props {
    /** Short heading shown above the card. Omit when the card stands without a heading. */
    title?: string;
    /** Quiet note beside the heading (for example, "this computer"). */
    note?: string;
    /** Accessible name for the section when `title` is omitted. */
    label?: string;
    /** Optional right-aligned control beside the heading (for example, an Add button). */
    action?: Snippet;
    class?: string;
    /** Extra HTML / data-* attributes placed on the outer section. */
    [key: string]: unknown;
    children: Snippet;
  }

  let { title, note = '', label, action, class: className = '', children, ...rest }: Props = $props();
  const headingId = $props.id();
</script>

<section
  class="iris-setting-group {className}"
  aria-labelledby={title ? headingId : undefined}
  aria-label={!title ? label : undefined}
  {...rest}
>
  {#if title || action}
    <div class="iris-setting-group-head">
      {#if title}
        <h2 id={headingId} class="iris-setting-group-title">{title}</h2>
      {/if}
      {#if note}
        <span class="iris-setting-group-note">{note}</span>
      {/if}
      {#if action}
        <div class="iris-setting-group-action">
          {@render action()}
        </div>
      {/if}
    </div>
  {/if}
  <div class="iris-card iris-setting-card">
    {@render children()}
  </div>
</section>

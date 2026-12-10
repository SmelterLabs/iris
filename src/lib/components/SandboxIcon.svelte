<script lang="ts" module>
  export type SandboxIconName =
    | 'reload'
    | 'wide'
    | 'normal'
    | 'window'
    | 'external'
    | 'disconnect'
    | 'connect'
    | 'settings'
    | 'copy';
</script>

<script lang="ts">
  /** Inline icons of the Sandbox tab, drawn in the current text color on a 16-unit grid. */
  interface Props {
    name: SandboxIconName;
    class?: string;
  }

  let { name, class: className = 'h-3.5 w-3.5' }: Props = $props();
</script>

<svg
  viewBox="0 0 16 16"
  class="shrink-0 {className}"
  fill="none"
  stroke="currentColor"
  stroke-width="1.3"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  {#if name === 'reload'}
    <path d="M13.25 8a5.25 5.25 0 1 1-1.6-3.77" />
    <path d="M13.25 2.25v2.5h-2.5" />
  {:else if name === 'wide'}
    <path d="M9.5 3.5 5 8l4.5 4.5M13 3.5v9" />
  {:else if name === 'normal'}
    <path d="M6.5 3.5 11 8l-4.5 4.5M3 3.5v9" />
  {:else if name === 'window'}
    <rect x="1.75" y="4.75" width="9.5" height="8.5" rx="1.5" />
    <path d="M4.75 4.75v-1a1 1 0 0 1 1-1h7.5a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-2" />
  {:else if name === 'external'}
    <path d="M9.25 2.75h4v4M13.25 2.75 7.5 8.5" />
    <path d="M11.25 9.5v2.75a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1H6.5" />
  {:else if name === 'disconnect'}
    <path d="M8 1.75v5.5" />
    <path d="M4.3 4.25a5.25 5.25 0 1 0 7.4 0" />
  {:else if name === 'connect'}
    <path d="M5.25 3.25v9.5l7.5-4.75z" />
  {:else if name === 'settings'}
    <circle cx="8" cy="8" r="2" />
    <path
      d="M8 1.75v1.5M8 12.75v1.5M1.75 8h1.5M12.75 8h1.5M3.6 3.6l1.05 1.05M11.35 11.35l1.05 1.05M3.6 12.4l1.05-1.05M11.35 4.65l1.05-1.05"
    />
  {:else if name === 'copy'}
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.5" />
    <path d="M10.75 5.25v-1.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.5" />
  {/if}
</svg>

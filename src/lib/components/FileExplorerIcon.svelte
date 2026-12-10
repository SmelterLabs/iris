<script lang="ts">
  /** Inline icons of the Files tab, drawn in the current text color on a 16-unit grid. */
  export type FileExplorerIconName =
    | 'chevron'
    | 'folder'
    | 'file'
    | 'refresh'
    | 'eye'
    | 'eye-off'
    | 'reveal'
    | 'home'
    | 'open'
    | 'attach'
    | 'copy'
    | 'clear';

  interface Props {
    name: FileExplorerIconName;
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
  {#if name === 'chevron'}
    <path d="m6 3.75 4.25 4.25L6 12.25" />
  {:else if name === 'folder'}
    <path
      d="M1.75 4.25a1 1 0 0 1 1-1h3l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"
    />
  {:else if name === 'file'}
    <path d="M4.25 1.75h5l2.5 2.5v9a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1z" />
    <path d="M9.25 1.75v2.5h2.5" />
  {:else if name === 'refresh'}
    <path d="M13.25 8a5.25 5.25 0 1 1-1.6-3.77" />
    <path d="M13.25 2.5v2.75H10.5" />
  {:else if name === 'eye'}
    <path d="M1.5 8s2.4-4.25 6.5-4.25S14.5 8 14.5 8s-2.4 4.25-6.5 4.25S1.5 8 1.5 8z" />
    <circle cx="8" cy="8" r="1.75" />
  {:else if name === 'eye-off'}
    <path d="M6.3 4a6.4 6.4 0 0 1 1.7-.25C12.1 3.75 14.5 8 14.5 8a11 11 0 0 1-1.9 2.4" />
    <path d="M10.6 11.6a6 6 0 0 1-2.6.65C3.9 12.25 1.5 8 1.5 8a10.8 10.8 0 0 1 2.9-3.2" />
    <path d="m2.5 2.5 11 11" />
  {:else if name === 'reveal'}
    <path d="M9.25 2.75h4v4M13.25 2.75 7.5 8.5" />
    <path d="M11.25 9.5v2.75a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1H6.5" />
  {:else if name === 'home'}
    <path d="M2.5 7.5 8 2.75l5.5 4.75" />
    <path d="M4 6.75v6.5h8v-6.5" />
  {:else if name === 'open'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
    <path d="M9.5 2.75v10.5M4.25 6.25h2.5M4.25 8.75h2.5" />
  {:else if name === 'attach'}
    <path
      d="m13 7.5-5.1 5.1a3 3 0 0 1-4.25-4.25l5.6-5.6a2 2 0 0 1 2.85 2.85l-5.6 5.6a1 1 0 0 1-1.42-1.42l5.1-5.1"
    />
  {:else if name === 'copy'}
    <rect x="5.25" y="5.25" width="8" height="8" rx="1.25" />
    <path d="M10.75 5.25v-1.5a1 1 0 0 0-1-1h-6a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h1.5" />
  {:else if name === 'clear'}
    <path d="m4.5 4.5 7 7M11.5 4.5l-7 7" />
  {/if}
</svg>

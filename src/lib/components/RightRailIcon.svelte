<script lang="ts">
  /** Inline icons of the right rail, drawn in the current text color on a 16-unit grid. */
  export type RightRailIconName =
    | 'rail'
    | 'environment'
    | 'artifacts'
    | 'files'
    | 'terminal'
    | 'web'
    | 'browser'
    | 'changes'
    | 'agents'
    | 'wide'
    | 'normal'
    | 'split'
    | 'unsplit'
    | 'maximize'
    | 'restore'
    | 'download'
    | 'close';

  interface Props {
    name: RightRailIconName;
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
  {#if name === 'rail'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
    <path d="M10 2.75v10.5" />
  {:else if name === 'environment'}
    <path d="M8 2 2 5.25 8 8.5l6-3.25L8 2Z" />
    <path d="m2 8.25 6 3.25 6-3.25" />
    <path d="m2 11.25 6 3.25 6-3.25" />
  {:else if name === 'artifacts'}
    <path d="M4.25 1.75h5l2.5 2.5v9a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-10.5a1 1 0 0 1 1-1z" />
    <path d="M9.25 1.75v2.5h2.5M5.75 8h4.5M5.75 10.75h3" />
  {:else if name === 'files'}
    <path
      d="M1.75 4.25a1 1 0 0 1 1-1h3l1.5 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1h-10.5a1 1 0 0 1-1-1z"
    />
  {:else if name === 'terminal'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
    <path d="M4.5 6.25 6.5 8l-2 1.75M8.25 10h3" />
  {:else if name === 'web'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
    <path d="M1.75 6h12.5M4 4.4h.01M6 4.4h.01" />
  {:else if name === 'browser'}
    <circle cx="8" cy="8" r="6.25" />
    <path d="M1.75 8h12.5M8 1.75c2 2.1 2 10.4 0 12.5M8 1.75c-2 2.1-2 10.4 0 12.5" />
  {:else if name === 'changes'}
    <circle cx="4.25" cy="3.75" r="1.5" />
    <circle cx="4.25" cy="12.25" r="1.5" />
    <circle cx="11.75" cy="8" r="1.5" />
    <path d="M4.25 5.25v5.5M4.25 8h6" />
  {:else if name === 'agents'}
    <circle cx="8" cy="3.5" r="1.75" />
    <circle cx="3.75" cy="12.25" r="1.75" />
    <circle cx="12.25" cy="12.25" r="1.75" />
    <path d="M8 5.25v2.25M8 7.5 3.75 10.5M8 7.5l4.25 3" />
  {:else if name === 'wide'}
    <path d="M9.5 3.5 5 8l4.5 4.5M13 3.5v9" />
  {:else if name === 'normal'}
    <path d="M6.5 3.5 11 8l-4.5 4.5M3 3.5v9" />
  {:else if name === 'split'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M8 2.75v10.5" />
  {:else if name === 'unsplit'}
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.75" />
    <path d="M8 2.75v10.5M10.25 6.25 12 8l-1.75 1.75" />
  {:else if name === 'maximize'}
    <path d="M9.5 2.5h4v4M13.5 2.5 9 7M6.5 13.5h-4v-4M2.5 13.5 7 9" />
  {:else if name === 'restore'}
    <path d="M13.5 6.5h-4v-4M9.5 6.5 14 2M2.5 9.5h4v4M6.5 9.5 2 14" />
  {:else if name === 'download'}
    <path d="M8 2.25v7.5M4.75 6.75 8 10l3.25-3.25M2.75 11.25v1.5a1 1 0 0 0 1 1h8.5a1 1 0 0 0 1-1v-1.5" />
  {:else if name === 'close'}
    <path d="m4 4 8 8M12 4l-8 8" />
  {/if}
</svg>

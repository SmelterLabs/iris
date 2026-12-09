<script lang="ts" module>
  // 16x16 stroke icons used by the session sidebar. Kept inline so the sidebar adds no
  // icon font or image requests.
  const PATHS = {
    folder: 'M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h6a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z',
    home: 'M2.25 7.5 8 2.5l5.75 5M3.75 6.5v6.75h8.5V6.5',
    chevron: 'm6 3.5 4.5 4.5L6 12.5',
    plus: 'M8 3v10M3 8h10',
    kebab: 'M8 3.6v.01M8 8v.01M8 12.4v.01',
    filter: 'M2.5 4.25h11M4.5 8h7M6.5 11.75h3',
    pin: 'M9.75 2.25 13.75 6.25 11.5 7 9.5 9l.25 2.75L4.25 6.25 7 6.5l2-2zM6.9 9.1 2.75 13.25',
    grabber: 'M6 4v.01M10 4v.01M6 8v.01M10 8v.01M6 12v.01M10 12v.01',
    archive: 'M2 3.25h12v2.5H2zM3 5.75v7h10v-7M6.5 8.5h3',
    check: 'm3.5 8.5 3 3 6-7',
    lock: 'M4.5 7.25h7v5.5h-7zM6 7.25V5.5a2 2 0 0 1 4 0v1.75',
  } as const;

  export type SidebarIconName = keyof typeof PATHS;
</script>

<script lang="ts">
  interface Props {
    name: SidebarIconName;
    /** Size in pixels at the standard text size; it follows the region's text size. */
    size?: number;
    class?: string;
  }

  let { name, size = 14, class: className = '' }: Props = $props();

  // Dot-style icons are drawn as zero-length round-capped strokes and need more weight.
  const dotted = $derived(name === 'kebab' || name === 'grabber');
</script>

<svg
  viewBox="0 0 16 16"
  width={size}
  height={size}
  class="shrink-0 {className}"
  style="width: calc({size}px * var(--iris-text-scale, 1)); height: calc({size}px * var(--iris-text-scale, 1));"
  fill="none"
  stroke="currentColor"
  stroke-width={dotted ? 1.9 : 1.3}
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={PATHS[name]} />
</svg>

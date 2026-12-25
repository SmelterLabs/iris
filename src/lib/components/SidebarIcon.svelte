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
    // The outline of the unread status symbol.
    unread:
      'M3.6 2.8h8.8a1.8 1.8 0 0 1 1.8 1.8v4.6a1.8 1.8 0 0 1-1.8 1.8H8.2L5 13.6V11H3.6a1.8 1.8 0 0 1-1.8-1.8V4.6a1.8 1.8 0 0 1 1.8-1.8z',
    // Attach menu and attachment chips.
    upload: 'M8 10.5V2.75M5 5.5l3-3 3 3M2.75 10v3.25h10.5V10',
    file: 'M4 1.75h5l3.25 3.25v9.25H4zM9 1.75V5h3.25',
    text: 'M4 1.75h5l3.25 3.25v9.25H4zM9 1.75V5h3.25M6 8.5h4.25M6 11h4.25',
    image: 'M2.25 3.25h11.5v9.5H2.25zM2.25 10.75l3.25-3.25 2.5 2.5 2-2 3.75 3.75M10.5 6v.01',
    clipboard: 'M5.5 2.75h-2v11h9v-11h-2M5.5 1.75h5v2h-5z',
    screenshot: 'M2 5V3h2.5M11.5 3H14v2M14 11v2h-2.5M4.5 13H2v-2M5.5 6h5v4h-5z',
    at: 'M10.5 8a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0zm0 0v1a1.6 1.6 0 0 0 3.2 0V8A5.7 5.7 0 1 0 11 12.9',
    link: 'M6.75 9.25a2.75 2.75 0 0 0 3.9 0l2.1-2.1a2.75 2.75 0 0 0-3.9-3.9l-.85.85M9.25 6.75a2.75 2.75 0 0 0-3.9 0l-2.1 2.1a2.75 2.75 0 0 0 3.9 3.9l.85-.85',
    clock: 'M8 2.25a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5zM8 5v3.25l2 1.25',
    code: 'm5.5 5-3 3 3 3M10.5 5l3 3-3 3',
    // A session row's background task mark: a command prompt.
    terminal: 'm3 4.5 3.5 3.5L3 11.5M8.5 11.75h4.5',
    close: 'm4 4 8 8M12 4l-8 8',
    warning: 'M8 2.5 14 13H2zM8 6.5v3M8 11.25v.01',
    chat: 'M2.25 3.25h11.5v7.5H7l-2.75 2.5v-2.5h-2z',
    search: 'M7 2.5a4.5 4.5 0 1 0 0 9 4.5 4.5 0 0 0 0-9zM10.5 10.5l3 3',
    // Model picker.
    star: 'm8 2.4 1.7 3.5 3.85.55-2.8 2.7.66 3.85L8 11.2 4.59 13l.66-3.85-2.8-2.7 3.85-.55z',
    refresh: 'M13.25 8a5.25 5.25 0 1 1-1.6-3.75M13.25 2.5v2.75H10.5',
    lock: 'M4.5 7.25h7v5.5h-7zM6 7.25V5.5a2 2 0 0 1 4 0v1.75',
    // Right-click menus.
    bookmark: 'M4.25 2.5h7.5v11L8 10.5l-3.75 3z',
    layers: 'M8 2.5 14 5.75 8 9 2 5.75zM2.5 8.5 8 11.5l5.5-3M2.5 11 8 14l5.5-3',
    copy: 'M5.75 5.75h7.5v7.5h-7.5zM10.25 5.75v-3h-7.5v7.5h3',
    cut: 'M4.25 10a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5zM11.75 10a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5zM5.3 10.4 11 2.5M10.7 10.4 5 2.5',
    quote: 'M3 4v8M6 5h7.25M6 8h7.25M6 11h4.5',
    fork: 'M4.5 2.25a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 10.75a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM11.5 2.25a1.5 1.5 0 1 0 0 3 1.5 1.5 0 0 0 0-3zM4.5 5.25v5.5M11.5 5.25c0 3-7 1.5-7 5.5',
    pencil: 'm2.75 13.25.6-2.9 7.4-7.4 2.3 2.3-7.4 7.4zM9.5 4.2l2.3 2.3',
    trash: 'M2.75 4.25h10.5M6.25 4.25v-1.5h3.5v1.5M4 4.25l.6 9h6.8l.6-9M6.75 7v3.75M9.25 7v3.75',
    external: 'M9.25 2.75h4v4M13.25 2.75 7.5 8.5M11.5 9.5v3.75H2.75V4.5H6.5',
    globe: 'M8 2.25a5.75 5.75 0 1 0 0 11.5 5.75 5.75 0 0 0 0-11.5zM2.25 8h11.5M8 2.25c-3 3.2-3 8.3 0 11.5M8 2.25c3 3.2 3 8.3 0 11.5',
    sliders: 'M2.5 4.75h6M11.5 4.75h2M2.5 11.25h2M7.5 11.25h6M10 3.25v3M6 9.75v3',
    eye: 'M1.75 8S4 3.75 8 3.75 14.25 8 14.25 8 12 12.25 8 12.25 1.75 8 1.75 8zM8 6.25a1.75 1.75 0 1 0 0 3.5 1.75 1.75 0 0 0 0-3.5z',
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
  data-icon={name}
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

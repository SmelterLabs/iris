<script lang="ts" module>
  /**
   * 24x24 stroke icons for the Settings page list. Kept inline so Settings adds no
   * icon font or image requests.
   */
  const PATHS = {
    appearance:
      'M12 3a9 9 0 1 0 0 18c1.5 0 2-1 2-2s-.6-1.5-.6-2.3c0-1 .8-1.7 1.8-1.7H17a4 4 0 0 0 4-4c0-4.5-4-8-9-8zM7.5 12h.01M9 7.5h.01M14.5 7.5h.01',
    chat: 'M21 12a8 8 0 0 1-11.5 7.2L4 21l1.8-5A8 8 0 1 1 21 12z',
    sidebar: 'M4 5h16v14H4zM10 5v14',
    bell: 'M6 9a6 6 0 0 1 12 0c0 6 2 7 2 7H4s2-1 2-7M10 20h4',
    status: 'M3 12h4l2.5-6 4 12 2.5-6H21',
    agents: 'M12 11a4 4 0 1 0 0-8 4 4 0 0 0 0 8zM4 21a8 8 0 0 1 16 0',
    projects: 'M3 6h6l2 2h10v11H3z',
    models: 'M12 3l8 4.5v9L12 21l-8-4.5v-9zM4 7.5l8 4.5 8-4.5M12 12v9',
    voice: 'M12 3a3 3 0 0 0-3 3v5a3 3 0 0 0 6 0V6a3 3 0 0 0-3-3zM6 11a6 6 0 0 0 12 0M12 17v4M9 21h6',
    providers: 'M15 8a4 4 0 1 0-3.8 5.3L13 15h2v2h2v2h3v-3l-5.3-5.3A4 4 0 0 0 15 8z',
    accounts: 'M16 11a3 3 0 1 0-3-3 3 3 0 0 0 3 3zM8 12a3.5 3.5 0 1 0-3.5-3.5A3.5 3.5 0 0 0 8 12zM2.5 20a5.5 5.5 0 0 1 11 0M14 19.5a4.5 4.5 0 0 1 7.5.5',
    gateways: 'M4 5h16v5H4zM4 14h16v5H4zM8 7.5h.01M8 16.5h.01',
    phone: 'M7 3h10v18H7zM11 18h2',
    sandboxes: 'M3 5h18v14H3zM3 9h18',
    shortcuts: 'M3 7h18v10H3zM7 11h.01M11 11h.01M15 11h.01M8 14h8',
    about: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM12 11v5M12 8h.01',
  } as const;

  export type SettingsIconName = keyof typeof PATHS;
</script>

<script lang="ts">
  interface Props {
    name: SettingsIconName;
    size?: number;
    class?: string;
  }

  let { name, size = 15, class: className = '' }: Props = $props();
</script>

<svg
  viewBox="0 0 24 24"
  width={size}
  height={size}
  class="shrink-0 {className}"
  data-settings-icon={name}
  fill="none"
  stroke="currentColor"
  stroke-width="1.7"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <path d={PATHS[name]} />
</svg>

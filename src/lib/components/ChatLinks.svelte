<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { browserDesktopRuntime, browserOpenExternal, browserSupport } from '../browserPaneIpc';
  import { clampPopupPosition, moveMenuFocus, portal } from '../menuKeys';

  let { onPane, onError }: {
    onPane: (url: string) => void;
    onError: (message: string) => void;
  } = $props();

  let menu = $state<HTMLDivElement>();
  let link = $state<{ anchor: HTMLAnchorElement; url: string; x: number; y: number } | null>(null);
  let available = $state(false);

  function external(url: string) {
    link = null;
    void browserOpenExternal(url).catch(() => onError('Could not open the link in your external browser.'));
  }

  async function route(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    const anchor = event.target.closest<HTMLAnchorElement>('.iris-md a[href]');
    if (!anchor || !/^https?:$/i.test(anchor.protocol)) return;
    // Cancel the webview navigation synchronously, including for nested Markdown labels.
    event.preventDefault();
    if (event.type !== 'contextmenu') return external(anchor.href);

    const rect = anchor.getBoundingClientRect();
    const at = event.clientX || event.clientY
      ? { x: event.clientX, y: event.clientY }
      : { x: rect.left, y: rect.bottom };
    link = { anchor, url: anchor.href, ...at };
    await tick();
    if (!menu || !link) return;
    Object.assign(link, clampPopupPosition(at, menu.getBoundingClientRect(), {
      width: window.innerWidth, height: window.innerHeight,
    }));
    menu.querySelector<HTMLElement>('button:enabled')?.focus({ preventScroll: true });
  }

  onMount(() => {
    // In the web client leave new tabs and the browser's own link menu alone.
    if (!browserDesktopRuntime()) return;
    void browserSupport().then((support) => (available = support.available), () => {});
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener('click', route, options);
    document.addEventListener('auxclick', route, options);
    document.addEventListener('contextmenu', route, options);
    document.addEventListener('pointerdown', (event) => {
      if (link && !menu?.contains(event.target as Node)) link = null;
    }, options);
    window.addEventListener('blur', () => (link = null), { signal: controller.signal });
    return () => controller.abort();
  });
</script>

{#if link}
  {@const url = link.url}
  <div
    use:portal
    bind:this={menu}
    class="iris-float fixed z-[100] max-h-[calc(100vh-16px)] w-56 max-w-[calc(100vw-16px)] overflow-y-auto p-1 text-xs"
    style:left="{link.x}px"
    style:top="{link.y}px"
    role="menu"
    aria-label="Open link"
    tabindex="-1"
    onkeydown={(event) => {
      if (event.key === 'Escape' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        link?.anchor.focus({ preventScroll: true });
        link = null;
      } else if (menu) moveMenuFocus(menu, event);
    }}
  >
    {#if available}
      <button type="button" role="menuitem" class="iris-menu-item" onclick={() => {
        onPane(url);
        link = null;
      }}>Open in Browser pane</button>
    {/if}
    <button type="button" role="menuitem" class="iris-menu-item" onclick={() => external(url)}>
      Open in external browser
    </button>
  </div>
{/if}

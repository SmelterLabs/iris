<script lang="ts">
  import { onMount } from 'svelte';
  import { browserDesktopRuntime, browserOpenExternal, browserSupport } from '../browserPaneIpc';
  import { registerContextMenuItems } from '../contextMenu';

  let { onPane, onError }: {
    onPane: (url: string) => void;
    onError: (message: string) => void;
  } = $props();

  let available = $state(false);

  function external(url: string) {
    void browserOpenExternal(url).catch(() => onError('Could not open the link in your external browser.'));
  }

  function chatLink(target: Element): HTMLAnchorElement | null {
    const anchor = target.closest<HTMLAnchorElement>('.iris-md a[href]');
    return anchor && /^https?:$/i.test(anchor.protocol) ? anchor : null;
  }

  function route(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    const anchor = chatLink(event.target);
    if (!anchor) return;
    // Cancel the webview navigation synchronously, including for nested Markdown labels.
    event.preventDefault();
    external(anchor.href);
  }

  onMount(() => {
    // In the web client leave new tabs and the browser's own link menu alone.
    if (!browserDesktopRuntime()) return;
    void browserSupport().then((support) => (available = support.available), () => {});
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener('click', route, options);
    document.addEventListener('auxclick', route, options);
    // Right-click: the link's destinations join the window's shared menu (ContextMenu.svelte).
    const unregister = registerContextMenuItems((target) => {
      const anchor = chatLink(target);
      if (!anchor) return null;
      const url = anchor.href;
      return [
        ...(available ? [{ id: 'open-link-pane', label: 'Open in Browser pane', run: () => onPane(url) }] : []),
        { id: 'open-link-external', label: 'Open in external browser', run: () => external(url) },
      ];
    });
    return () => {
      controller.abort();
      unregister();
    };
  });
</script>

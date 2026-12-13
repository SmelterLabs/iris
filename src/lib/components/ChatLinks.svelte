<script lang="ts">
  import { onMount } from 'svelte';
  import { browserDesktopRuntime, browserOpenExternal, browserSupport } from '../browserPaneIpc';
  import { registerMenuArea } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';

  let { onPane, onError }: {
    onPane: (url: string) => void;
    onError: (message: string) => void;
  } = $props();

  let available = $state(false);

  function external(url: string) {
    void browserOpenExternal(url).catch(() => onError('Could not open the link in your external browser.'));
  }

  const webLink = (target: Element) => {
    const anchor = target.closest<HTMLAnchorElement>('.iris-md a[href]');
    return anchor && /^https?:$/i.test(anchor.protocol) ? anchor : null;
  };

  function route(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    const anchor = webLink(event.target);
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
    // A right-click on a web link: where to open it. It never opens in the main window.
    const unregister = registerMenuArea({
      id: 'link',
      selector: '.iris-md a[href]',
      label: 'Link',
      exclusive: true,
      desktopOnly: true,
      items: ({ element }) => {
        const anchor = webLink(element);
        if (!anchor) return null;
        const url = anchor.href;
        return [
          available && { id: 'open-pane', label: 'Open in Browser pane', icon: 'globe', run: () => onPane(url) },
          { id: 'open-external', label: 'Open in external browser', icon: 'external', run: () => external(url) },
          {
            id: 'copy-link',
            label: 'Copy link',
            icon: 'link',
            run: () => copyText(url).catch(() => onError('Could not copy the link.')),
          },
        ];
      },
    });
    return () => {
      controller.abort();
      unregister();
    };
  });
</script>

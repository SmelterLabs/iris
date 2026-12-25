<script lang="ts">
  import { onMount } from 'svelte';
  import { registerMenuArea } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { openWebLink } from '../ipc';
  import { isTauriRuntime } from '../transport';

  let { onError }: { onError: (message: string) => void } = $props();

  function external(url: string) {
    void openWebLink(url).catch(() => onError('Could not open the link in your external browser.'));
  }

  const webLink = (target: Element) => {
    const anchor = target.closest<HTMLAnchorElement>('.iris-md a[href]');
    return anchor && /^https?:$/i.test(anchor.protocol) ? anchor : null;
  };

  /** Where a link leads. A link in a drawing can name two places; then it leads nowhere. */
  function destination(link: Element): URL | null {
    const [address, other] = [link.getAttribute('href'), link.getAttribute('xlink:href')];
    if (address !== null && other !== null && address !== other) return null;
    try {
      return new URL(address ?? other ?? '', document.baseURI);
    } catch {
      return null;
    }
  }

  function route(event: MouseEvent) {
    if (event.defaultPrevented || !(event.target instanceof Element)) return;
    if (event.type === 'auxclick' && event.button !== 1) return;
    const link = event.target.closest('.iris-md a');
    if (!link || !(link.hasAttribute('href') || link.hasAttribute('xlink:href'))) return;
    const url = destination(link);
    if (url?.protocol === 'mailto:' || url?.protocol === 'tel:') return;
    // Cancel the webview navigation synchronously, including for nested Markdown labels.
    event.preventDefault();
    // A picture in a link that still waits to be loaded: the click is for the picture.
    if (event.target.closest('[data-remote-media]')) return;
    if (url && /^https?:$/.test(url.protocol)) external(url.href);
  }

  onMount(() => {
    // In the web client leave new tabs and the browser's own link menu alone.
    if (!isTauriRuntime()) return;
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

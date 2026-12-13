<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import {
    CLOSED_PANE,
    addressFieldText,
    browserUnavailable,
    describeNotice,
    isStartPage,
    normalizeAddress,
    overlayElements,
    paneBounds,
    paneHideReason,
    sameRect,
    type PaneNotice,
    type PaneRect,
    type PaneSnapshot,
  } from '../browserPane';
  import {
    browserBack,
    browserClose,
    browserDesktopRuntime,
    browserErrorText,
    browserForward,
    browserNavigate,
    browserOpen,
    browserOpenExternal,
    browserPlace,
    browserReload,
    browserStop,
    browserSupport,
    onBrowserNotice,
    onBrowserState,
    type BrowserSupport,
  } from '../browserPaneIpc';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import type { RightRailTabProps } from '../rightRailTabs';
  import BrowserExtensionsMenu from './BrowserExtensionsMenu.svelte';
  import { isExtensionPageUrl } from '../browserExtensions';

  /**
   * The Browser tab of the right rail: a toolbar, and a web page below it.
   *
   * The page is not an element of this component. It is a native webview that Rust lays
   * over the window at the rectangle of the placeholder element below (`browser.rs`), so it
   * is drawn above everything the interface draws. This component therefore does two jobs
   * besides the toolbar: it reports the placeholder's rectangle whenever it changes, and it
   * takes the page off screen whenever it is not the tab showing or something of the
   * interface has to appear over it (`paneHideReason` in `browserPane.ts`).
   *
   * The component exists only while the rail is open (the rail unmounts its tab bodies when
   * it closes). Mounting creates the page; unmounting destroys it and its engine.
   */
  let { active, context, resizing = false }: RightRailTabProps = $props();

  const desktop = browserDesktopRuntime();

  let support = $state<BrowserSupport | null>(null);
  let supportError = $state<string | null>(null);
  const unavailable = $derived(browserUnavailable(desktop, support));

  let pane = $state<PaneSnapshot>(CLOSED_PANE);
  /** Whether the page exists; false until `browser_open` answered. */
  let opened = $state(false);
  let openError = $state<string | null>(null);
  let opening = false;

  let notice = $state<PaneNotice | null>(null);
  let actionError = $state<string | null>(null);

  // --- Address field ----------------------------------------------------------------------
  let addressInput = $state<HTMLInputElement | null>(null);
  let addressText = $state('');
  let editingAddress = $state(false);

  $effect(() => {
    const shown = addressFieldText(pane.url);
    if (!untrack(() => editingAddress)) addressText = shown;
  });

  async function run(action: () => Promise<void>, fallback: string) {
    actionError = null;
    try {
      await action();
    } catch (err) {
      actionError = browserErrorText(err, fallback);
    }
  }

  // The tab's header in the rail offers Reload while this body is mounted.
  $effect(() =>
    provideRailTabActions('web', () => ({
      reload: {
        run: () => run(browserReload, 'The page could not be reloaded.'),
        disabled: !opened || isStartPage(pane),
      },
    })),
  );

  function submitAddress(e: SubmitEvent) {
    e.preventDefault();
    const result = normalizeAddress(addressText);
    if (result.kind === 'empty') return;
    if (result.kind === 'refused') {
      actionError = result.message;
      return;
    }
    navigate(result.url);
  }

  function navigate(url: string) {
    notice = null;
    editingAddress = false;
    addressText = url;
    addressInput?.blur();
    void run(() => browserNavigate(url), 'The page could not be opened.');
  }

  function handleAddressKeydown(e: KeyboardEvent) {
    if (e.key !== 'Escape') return;
    // Give up the edit: the field shows the page on screen again.
    e.preventDefault();
    e.stopPropagation();
    editingAddress = false;
    addressText = addressFieldText(pane.url);
    addressInput?.blur();
  }

  // --- Where the page sits, and whether it may be on screen -------------------------------
  let placeholder = $state<HTMLDivElement | null>(null);
  let rect = $state.raw<PaneRect | null>(null);
  let overlays = $state.raw<PaneRect[]>([]);
  let inert = $state(false);
  let documentVisible = $state(typeof document === 'undefined' || !document.hidden);

  /** The tab draws its own content where the page would be. */
  const covered = $derived(!opened || isStartPage(pane));
  const hideReason = $derived(
    paneHideReason({
      active,
      documentVisible,
      inert,
      resizing,
      covered,
      pane: rect,
      overlays,
    }),
  );

  function toRect(box: DOMRect): PaneRect {
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }

  function measure() {
    if (!placeholder) return;
    const next = paneBounds(toRect(placeholder.getBoundingClientRect()));
    if (!sameRect(next, rect)) rect = next;
    inert = placeholder.closest('[inert]') !== null;
  }

  // While a menu, popover or dialog is in the page, its rectangle is read once per frame:
  // such a surface can move and grow after it opened. With none there is no frame loop.
  let overlayFrame = 0;

  function trackOverlays() {
    overlayFrame = 0;
    if (!placeholder) return;
    const elements = overlayElements(placeholder);
    const next = elements
      .map((element) => toRect(element.getBoundingClientRect()))
      .filter((box) => box.width > 0 && box.height > 0);
    if (next.length !== overlays.length || next.some((box, i) => !sameRect(box, overlays[i]))) {
      overlays = next;
    }
    if (elements.length > 0) overlayFrame = requestAnimationFrame(trackOverlays);
  }

  function overlaysChanged() {
    if (overlayFrame) cancelAnimationFrame(overlayFrame);
    trackOverlays();
  }

  function handleVisibility() {
    documentVisible = !document.hidden;
  }

  // The observers run only while this tab is the one on screen.
  $effect(() => {
    const element = placeholder;
    if (!element || !active || unavailable) return;
    measure();
    const resize = new ResizeObserver(measure);
    resize.observe(element);
    // A change of the window's scale moves the page without resizing the placeholder.
    const scale = window.matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`);
    const rescale = () => {
      lastPlaced = null;
      measure();
      syncPane();
    };
    scale.addEventListener('change', rescale);
    window.addEventListener('resize', measure);
    document.addEventListener('visibilitychange', handleVisibility);
    // Floating surfaces are added to and removed from the page, never hidden with CSS.
    const surfaces = new MutationObserver(overlaysChanged);
    surfaces.observe(document.body, { childList: true, subtree: true });
    const inertness = new MutationObserver(measure);
    inertness.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['inert'],
      subtree: true,
    });
    overlaysChanged();
    return () => {
      resize.disconnect();
      scale.removeEventListener('change', rescale);
      window.removeEventListener('resize', measure);
      document.removeEventListener('visibilitychange', handleVisibility);
      surfaces.disconnect();
      inertness.disconnect();
      if (overlayFrame) cancelAnimationFrame(overlayFrame);
      overlayFrame = 0;
    };
  });

  /** What the page was last told, so nothing is sent twice. */
  let lastPlaced: { rect: PaneRect | null; visible: boolean } | null = null;

  function syncPane() {
    if (!opened) return;
    const visible = hideReason === null;
    const bounds = visible ? rect : null;
    if (lastPlaced && lastPlaced.visible === visible && (!visible || sameRect(lastPlaced.rect, bounds))) {
      return;
    }
    lastPlaced = { rect: bounds, visible };
    void browserPlace(bounds, visible).catch(() => {
      // The next change sends the whole placement again.
      lastPlaced = null;
    });
  }

  $effect(() => {
    void hideReason;
    void rect;
    void opened;
    untrack(syncPane);
  });

  // --- Lifecycle of the page ----------------------------------------------------------------
  let destroyed = false;
  let unlisten: Array<() => void> = [];

  $effect(() => {
    const url = context.pendingBrowserUrl;
    if (!active || !opened || !url) return;
    untrack(() => {
      context.onBrowserUrlTaken?.();
      navigate(url);
    });
  });

  async function openPane() {
    if (opening || opened || destroyed || !rect) return;
    opening = true;
    openError = null;
    try {
      // Created off screen; the placement effect shows it once it may be seen.
      const snapshot = await browserOpen(rect, false);
      if (destroyed) return;
      pane = snapshot;
      lastPlaced = { rect: null, visible: false };
      opened = true;
    } catch (err) {
      openError = browserErrorText(err, 'The page could not be started.');
    } finally {
      opening = false;
    }
  }

  // The page is created once the placeholder has a size, which is when the tab is first shown.
  $effect(() => {
    if (support?.available && rect && !opened && !openError) untrack(() => void openPane());
  });

  onMount(() => {
    if (!desktop) return;
    void (async () => {
      try {
        const stops = await Promise.all([
          onBrowserState((snapshot) => {
            if (snapshot.failure) {
              // The page was closed for good, for instance when it could not be restarted
              // after a change of extensions. A page that is only being restarted reports
              // a closed snapshot without a reason and stays "opened".
              opened = false;
              pane = CLOSED_PANE;
              openError = snapshot.failure;
              return;
            }
            if (opened || snapshot.open) pane = snapshot;
          }),
          onBrowserNotice((next) => (notice = next)),
        ]);
        if (destroyed) stops.forEach((stop) => stop());
        else unlisten = stops;
        support = await browserSupport();
      } catch (err) {
        supportError = browserErrorText(err, 'The Browser tab could not be started.');
      }
    })();
  });

  onDestroy(() => {
    destroyed = true;
    unlisten.forEach((stop) => stop());
    if (overlayFrame) cancelAnimationFrame(overlayFrame);
    // The rail closed: the page and its engine go away with the tab.
    if (desktop && support?.available) void browserClose().catch(() => {});
  });

  const hiddenHint = $derived(
    hideReason === 'overlay'
      ? 'The page is hidden while a menu or dialog is open over it.'
      : hideReason === 'resizing'
        ? 'The page comes back when you let go.'
        : '',
  );
</script>

{#snippet icon(name: 'back' | 'forward' | 'reload' | 'stop' | 'external' | 'close')}
  <svg
    viewBox="0 0 16 16"
    class="h-3.5 w-3.5 shrink-0"
    fill="none"
    stroke="currentColor"
    stroke-width="1.4"
    stroke-linecap="round"
    stroke-linejoin="round"
    aria-hidden="true"
  >
    {#if name === 'back'}
      <path d="M9.75 3.5 5.25 8l4.5 4.5" />
    {:else if name === 'forward'}
      <path d="M6.25 3.5 10.75 8l-4.5 4.5" />
    {:else if name === 'reload'}
      <path d="M13 8a5 5 0 1 1-1.6-3.7M13 2.75v2.5h-2.5" />
    {:else if name === 'stop' || name === 'close'}
      <path d="m4 4 8 8M12 4l-8 8" />
    {:else if name === 'external'}
      <path d="M9.25 2.75h4v4M13.25 2.75 7.5 8.5M11.25 9.5v2.75a1 1 0 0 1-1 1h-6.5a1 1 0 0 1-1-1v-6.5a1 1 0 0 1 1-1H6.5" />
    {/if}
  </svg>
{/snippet}

{#snippet toolButton(
  name: 'back' | 'forward' | 'reload' | 'stop' | 'external',
  label: string,
  disabled: boolean,
  onclick: () => void,
)}
  <button
    type="button"
    class="iris-wash-hover flex h-6 w-6 shrink-0 items-center justify-center rounded-md iris-dim disabled:opacity-40"
    aria-label={label}
    title={label}
    data-browser-action={name}
    {disabled}
    {onclick}
  >
    {@render icon(name)}
  </button>
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-browser-tab>
  {#if unavailable || supportError}
    <div
      class="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
      data-browser-view="unavailable"
    >
      <h2 class="text-sm font-medium iris-ink">
        {unavailable?.title ?? 'The Browser tab could not be started'}
      </h2>
      <p class="max-w-[26rem] text-xs leading-relaxed iris-muted" role="status">
        {unavailable?.detail ?? supportError}
      </p>
    </div>
  {:else}
    <div class="iris-hairline-b flex h-9 shrink-0 items-center gap-0.5 px-1.5" data-browser-toolbar>
      {@render toolButton('back', 'Back', !opened || !pane.canGoBack, () =>
        void run(browserBack, 'The page could not go back.'),
      )}
      {@render toolButton('forward', 'Forward', !opened || !pane.canGoForward, () =>
        void run(browserForward, 'The page could not go forward.'),
      )}
      {#if pane.loading}
        {@render toolButton('stop', 'Stop loading', !opened, () =>
          void run(browserStop, 'The page could not be stopped.'),
        )}
      {:else}
        {@render toolButton('reload', 'Reload', !opened || isStartPage(pane), () =>
          void run(browserReload, 'The page could not be reloaded.'),
        )}
      {/if}

      <form class="mx-1 flex min-w-0 flex-1" onsubmit={submitAddress}>
        <input
          type="text"
          class="iris-input h-6 w-full min-w-0 px-2 text-[11px]"
          inputmode="url"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          placeholder="Enter an address or search"
          aria-label="Address"
          title={pane.title || undefined}
          disabled={!opened}
          data-browser-address
          bind:this={addressInput}
          bind:value={addressText}
          onfocus={(e) => {
            editingAddress = true;
            e.currentTarget.select();
          }}
          onblur={() => {
            editingAddress = false;
            addressText = addressFieldText(pane.url);
          }}
          onkeydown={handleAddressKeydown}
        />
      </form>

      <!--
        The pane's extensions menu: the page has no browser toolbar, so this is where an
        extension's pop-up and options page are opened from. Its button is `shrink-0`; the
        address field takes the remaining width. The menu carries `iris-float`, which is
        what takes the page off screen while it is open.
      -->
      <BrowserExtensionsMenu
        disabled={!opened}
        active={active && !inert}
        onManage={context.openSettings ? () => context.openSettings?.('browser') : undefined}
        onError={(message) => (actionError = message)}
      />

      {@render toolButton('external', 'Open in system browser', !opened || isStartPage(pane) || isExtensionPageUrl(pane.url), () =>
        void run(() => browserOpenExternal(), 'The page could not be opened in the system browser.'),
      )}
    </div>

    {#if notice}
      <div
        class="iris-tint-warn mx-2 mt-2 flex shrink-0 items-start gap-2 rounded-lg px-3 py-2 text-xs"
        role="status"
        data-browser-notice={notice.kind}
      >
        <div class="min-w-0 flex-1">
          <p class="leading-relaxed">{describeNotice(notice)}</p>
          <p class="mt-0.5 select-text truncate font-mono text-[10.5px] iris-dim" title={notice.url}>
            {notice.url}
          </p>
        </div>
        {#if notice.kind === 'download_blocked'}
          {@const url = notice.url}
          <button
            type="button"
            class="iris-control shrink-0 px-2 py-0.5 text-[11px]"
            data-browser-notice-open
            onclick={() =>
              void run(
                () => browserOpenExternal(url),
                'The address could not be opened in the system browser.',
              )}
          >
            Open in system browser
          </button>
        {/if}
        <button
          type="button"
          class="iris-wash-hover flex h-5 w-5 shrink-0 items-center justify-center rounded-md iris-dim"
          aria-label="Dismiss"
          title="Dismiss"
          data-browser-notice-dismiss
          onclick={() => (notice = null)}
        >
          {@render icon('close')}
        </button>
      </div>
    {/if}
    {#if actionError}
      <p class="iris-tint-err mx-2 mt-2 shrink-0 rounded-lg px-3 py-2 text-xs" role="alert">
        {actionError}
      </p>
    {/if}

    <!--
      The placeholder: the page is laid over this element's rectangle. It keeps a few
      pixels clear of the rail's left edge, where the resize handle is. Whatever is drawn
      inside it shows only while the page is off screen.
    -->
    <div class="relative ml-1 mt-px min-h-0 min-w-0 flex-1" data-browser-view={covered ? 'start' : 'page'}>
      <div
        class="absolute inset-0"
        data-browser-placeholder
        data-pane-hidden={hideReason ?? undefined}
        bind:this={placeholder}
      ></div>
      {#if openError}
        <div class="absolute inset-0 flex flex-col items-center justify-center gap-3 p-6 text-center">
          <p class="max-w-[26rem] text-xs leading-relaxed iris-muted" role="alert">{openError}</p>
          <button
            type="button"
            class="iris-btn-primary px-3 py-1.5 text-xs"
            onclick={() => {
              openError = null;
              void openPane();
            }}
          >
            Try again
          </button>
        </div>
      {:else if !opened}
        <p class="absolute inset-x-0 top-6 text-center text-xs iris-dim" role="status">Starting…</p>
      {:else if covered}
        <div
          class="absolute inset-0 flex flex-col items-center justify-center gap-2 overflow-y-auto p-6 text-center"
          data-browser-start
        >
          <h2 class="text-sm font-medium iris-ink">Browser</h2>
          <p class="max-w-[24rem] text-xs leading-relaxed iris-muted">
            Enter an address above to open a page. Sites you sign in to here stay signed in,
            separately from your own browser.
          </p>
          {#if context.openSettings}
            <button
              type="button"
              class="iris-pill px-2.5 py-0.5 text-[11px]"
              onclick={() => context.openSettings?.('browser')}
            >
              Browser settings
            </button>
          {/if}
        </div>
      {:else if hiddenHint}
        <p class="absolute inset-x-0 top-6 px-6 text-center text-xs iris-dim" data-browser-hidden-hint>
          {hiddenHint}
        </p>
      {/if}
    </div>
  {/if}
</div>

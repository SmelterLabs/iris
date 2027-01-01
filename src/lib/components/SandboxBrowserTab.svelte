<script lang="ts" module>
  // Remembered while the app runs. The selected sandbox is used only where the app does not
  // keep one for each chat session (`context.sandboxSelection`).
  let rememberedSandboxId: string | null = null;
  let rememberedKeepAlive = true;

  /** Test-only: forget what an earlier mount remembered. */
  export function _resetSandboxTabMemoryForTest(): void {
    rememberedSandboxId = null;
    rememberedKeepAlive = true;
  }
</script>

<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import {
    REACHABILITY_POLL_MS,
    describeReachability,
    onShowSandbox,
    pickSandbox,
    reachabilityOf,
    safeSandboxUrl,
    sandboxView,
    type SandboxConfig,
    type SandboxProbeResult,
    type SandboxTone,
  } from '../sandboxes';
  import {
    listSandboxes,
    listenSandboxesChanged,
    openSandboxExternally,
    openSandboxWindow,
    testSandboxConnection,
    updateSandbox,
  } from '../sandboxesIpc';
  import { onEventsMissed } from '../transport';
  import { provideRailTabActions } from '../contextMenus/rightRail';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { parseCommandError } from '../settings/workspace';
  import SandboxIcon, { type SandboxIconName } from './SandboxIcon.svelte';
  import SandboxSetupGuide from './SandboxSetupGuide.svelte';

  /**
   * The Sandbox tab of the right rail: the user's own browser sandbox in a frame.
   *
   * A frame is mounted only after a connection test of the address has passed, so a sandbox
   * that is down, or one that refuses to be framed, gets a sentence and a button instead of
   * a blank frame. The component exists only while the rail is open in a chat session that
   * uses the Sandbox (the rail unmounts its tab bodies when it closes, and this one when the
   * session on screen does not use it), so nothing here loads otherwise.
   */
  let { active, context, rail = null }: RightRailTabProps = $props();

  const DOT: Record<SandboxTone, string> = {
    ok: 'iris-dot-ok',
    warn: 'iris-dot-warn',
    err: 'iris-dot-err',
    dim: 'iris-dot-dim',
  };

  let sandboxes = $state<SandboxConfig[]>([]);
  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  /** The choice kept here, for a host that does not keep one per session. */
  let ownSelectedId = $state<string | null>(rememberedSandboxId);
  /** The app keeps the selection of each chat session; without it the tab keeps its own. */
  const selectedId = $derived(
    context.sandboxSelection ? context.sandboxSelection.selectedId : ownSelectedId,
  );
  let keepAlive = $state(rememberedKeepAlive);

  /** Whether the user wants the sandbox loaded. Disconnect turns it off. */
  let connected = $state(true);
  /** Disconnected by leaving the tab (not by the button): reconnect on return. */
  let leftDisconnected = false;
  /** The test a frame waits for. Later checks never take a shown frame away. */
  let gate = $state<SandboxProbeResult | null>(null);
  /** The most recent test, for the reachability indicator. */
  let live = $state<SandboxProbeResult | null>(null);
  let checking = $state(false);
  let frameLoaded = $state(false);
  let reloadCount = $state(0);
  let actionError = $state<string | null>(null);
  let switching = $state(false);

  let gateRequest = 0;
  let liveRequest = 0;
  let unlisten: (() => void) | null = null;
  let destroyed = false;

  /**
   * An agent started using a sandbox: show it, connected. An app that keeps the selection per
   * session has recorded it already; reporting it again would count as the user's own choice.
   */
  const stopShowRequests = onShowSandbox((id) => {
    if (!context.sandboxSelection) select(id);
    if (!connected) void connect();
  });

  const sandbox = $derived(pickSandbox(sandboxes, selectedId));
  const frameUrl = $derived(sandbox ? safeSandboxUrl(sandbox.url) : null);
  const view = $derived(sandbox ? sandboxView(sandbox, connected, gate) : null);
  const reach = $derived(describeReachability(reachabilityOf(live, checking)));
  /** What decides whether the current sandbox has to be tested again. */
  const sandboxKey = $derived(sandbox ? `${sandbox.id}|${sandbox.url}|${sandbox.displayMode}` : '');

  function failedProbe(err: unknown): SandboxProbeResult {
    return {
      outcome: 'unreachable',
      message: `The connection test could not run: ${parseCommandError(err).message}`,
      displayMode: null,
      reason: null,
      httpStatus: null,
      latencyMs: null,
      url: null,
    };
  }

  async function probe(url: string): Promise<SandboxProbeResult> {
    try {
      return await testSandboxConnection(url);
    } catch (err) {
      return failedProbe(err);
    }
  }

  /** Test the sandbox, then let the view decide what to show. */
  async function connect() {
    const target = sandbox;
    connected = true;
    leftDisconnected = false;
    actionError = null;
    gate = null;
    frameLoaded = false;
    const request = ++gateRequest;
    liveRequest += 1;
    if (!target || target.displayMode === 'window' || !safeSandboxUrl(target.url)) {
      void refreshReachability();
      return;
    }
    checking = true;
    const result = await probe(target.url);
    if (destroyed || request !== gateRequest) return;
    checking = false;
    gate = result;
    live = result;
  }

  function disconnect(byLeaving = false) {
    gateRequest += 1;
    connected = false;
    leftDisconnected = byLeaving;
    gate = null;
    frameLoaded = false;
  }

  async function refreshReachability() {
    const target = sandbox;
    if (!target || !safeSandboxUrl(target.url) || document.visibilityState !== 'visible') return;
    const request = ++liveRequest;
    checking = true;
    const result = await probe(target.url);
    if (destroyed || request !== liveRequest) return;
    checking = false;
    live = result;
  }

  function reload() {
    if (view === 'frame') {
      frameLoaded = false;
      reloadCount += 1;
      void refreshReachability();
    } else {
      void connect();
    }
  }

  async function run(action: (target: SandboxConfig) => Promise<unknown>) {
    const target = sandbox;
    if (!target) return;
    actionError = null;
    try {
      await action(target);
    } catch (err) {
      actionError = parseCommandError(err).message;
    }
  }

  // The tab's header in the rail offers what the toolbar does, while this body is mounted.
  $effect(() =>
    provideRailTabActions('browser', () =>
      sandbox
        ? {
            reload: { run: reload, disabled: view === 'disconnected' || view === 'invalid' },
            extra: [
              {
                id: 'open-window',
                label: 'Open in dedicated window',
                icon: 'external',
                disabled: view === 'invalid',
                run: () => run(openSandboxWindow),
              },
            ],
          }
        : {},
    ),
  );

  /** Save where this sandbox is shown, from one of the explanation screens. */
  async function setDisplayMode(mode: SandboxConfig['displayMode']) {
    switching = true;
    await run(async (target) => {
      sandboxes = await updateSandbox(target.id, {
        name: target.name,
        url: target.url,
        description: target.description ?? null,
        displayMode: mode,
      });
    });
    switching = false;
  }

  function select(id: string) {
    ownSelectedId = id;
    rememberedSandboxId = id;
    context.sandboxSelection?.onSelect(id);
  }

  function handleSaved(list: SandboxConfig[], savedId: string | null) {
    sandboxes = list;
    if (savedId) select(savedId);
  }

  const stopMissed = onEventsMissed(() => {
    void listSandboxes().then(
      (list) => {
        if (!destroyed) sandboxes = list;
      },
      () => {
        // The list on screen stays.
      },
    );
  });

  onMount(() => {
    void (async () => {
      try {
        const stop = await listenSandboxesChanged((list) => (sandboxes = list));
        if (destroyed) stop();
        else unlisten = stop;
        sandboxes = await listSandboxes();
      } catch (err) {
        loadError = parseCommandError(err).message;
      } finally {
        loaded = true;
      }
    })();
  });

  onDestroy(() => {
    destroyed = true;
    unlisten?.();
    stopMissed();
    stopShowRequests();
  });

  // A different sandbox, or a changed address or display: start over with a fresh test.
  $effect(() => {
    void sandboxKey;
    untrack(() => {
      live = null;
      if (!sandbox) {
        gate = null;
        return;
      }
      if (connected && active) void connect();
      else gate = null;
    });
  });

  // Leaving the tab: keep the frame (default) or free it. Coming back: reconnect what
  // leaving disconnected, or a sandbox that changed while the tab was hidden.
  $effect(() => {
    const onScreen = active;
    untrack(() => {
      if (!onScreen) {
        if (!keepAlive && connected) disconnect(true);
        return;
      }
      if (leftDisconnected || (connected && sandbox && !gate && sandbox.displayMode !== 'window')) {
        void connect();
      }
    });
  });

  // The reachability indicator is refreshed only while this tab is on screen.
  $effect(() => {
    if (!active || !sandboxKey) return;
    const timer = setInterval(() => void refreshReachability(), REACHABILITY_POLL_MS);
    return () => clearInterval(timer);
  });

  $effect(() => {
    rememberedKeepAlive = keepAlive;
  });
</script>

{#snippet toolButton(
  icon: SandboxIconName,
  label: string,
  onclick: () => void,
  disabled: boolean,
  key: string,
)}
  <button
    type="button"
    class="iris-wash-hover flex h-6 w-6 shrink-0 items-center justify-center rounded-md iris-dim disabled:opacity-40"
    aria-label={label}
    title={label}
    data-sandbox-action={key}
    {disabled}
    {onclick}
  >
    <SandboxIcon name={icon} />
  </button>
{/snippet}

{#snippet notice(title: string, body: string, kind: string)}
  <div
    class="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 overflow-y-auto p-6 text-center"
    data-sandbox-view={kind}
  >
    <h2 class="text-sm font-medium iris-ink">{title}</h2>
    <p class="max-w-[26rem] text-xs leading-relaxed iris-muted" role="status">{body}</p>
    <div class="flex flex-wrap items-center justify-center gap-2">
      {#if kind === 'window' || kind === 'blocked'}
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs"
          data-sandbox-open-window
          onclick={() => void run(openSandboxWindow)}
        >
          Open in dedicated window
        </button>
      {/if}
      {#if kind === 'blocked'}
        <button
          type="button"
          class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={switching}
          onclick={() => void setDisplayMode('window')}
        >
          Always use its own window
        </button>
      {/if}
      {#if kind === 'window'}
        <button
          type="button"
          class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={switching}
          onclick={() => void setDisplayMode('embedded')}
        >
          Try showing it in the rail
        </button>
      {/if}
      {#if kind === 'unreachable'}
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs"
          data-sandbox-retry
          onclick={() => void connect()}
        >
          Try again
        </button>
      {/if}
      {#if kind === 'disconnected'}
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs"
          data-sandbox-connect
          onclick={() => void connect()}
        >
          Connect
        </button>
      {/if}
      {#if kind === 'invalid' && context.openSettings}
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs"
          onclick={() => context.openSettings?.('sandboxes')}
        >
          Open Settings
        </button>
      {/if}
    </div>
  </div>
{/snippet}

<div class="flex min-h-0 min-w-0 flex-1 flex-col" data-sandbox-tab>
  {#if !loaded}
    <p class="p-6 text-center text-xs iris-dim" role="status">Loading…</p>
  {:else if loadError}
    <p class="iris-tint-err m-3 rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
  {:else if !sandbox}
    <div class="min-h-0 flex-1 overflow-y-auto px-4 py-4" data-sandbox-view="setup">
      <h2 class="mb-3 text-sm font-medium iris-ink">Connect your browser sandbox</h2>
      <SandboxSetupGuide {sandboxes} idPrefix="rail-sandbox" onSaved={handleSaved} />
    </div>
  {:else}
    <div class="iris-hairline-b flex min-h-9 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1 px-2 py-1">
      {#if sandboxes.length > 1}
        <select
          class="iris-input h-6 min-w-0 max-w-[11rem] flex-1 px-1.5 text-scaled-[11px]"
          aria-label="Sandbox"
          data-sandbox-selector
          value={sandbox.id}
          onchange={(e) => select(e.currentTarget.value)}
        >
          {#each sandboxes as item (item.id)}
            <option value={item.id}>{item.name}</option>
          {/each}
        </select>
      {:else}
        <span class="min-w-0 flex-1 truncate text-scaled-[11px] font-medium iris-text" title={sandbox.name}>
          {sandbox.name}
        </span>
      {/if}

      <span
        class="inline-flex shrink-0 items-center gap-1.5 text-scaled-[11px] iris-muted"
        role="status"
        title={live?.message ?? reach.label}
        data-sandbox-reachability={reachabilityOf(live, checking)}
      >
        <span class="h-1.5 w-1.5 rounded-full {DOT[reach.tone]}" aria-hidden="true"></span>
        {reach.label}
      </span>

      <div class="ml-auto flex shrink-0 items-center gap-0.5 max-md:w-full max-md:justify-between">
        {@render toolButton('reload', 'Reload', reload, view === 'disconnected' || view === 'invalid', 'reload')}
        {#if rail}
          {@render toolButton(
            rail.wide ? 'normal' : 'wide',
            rail.wide ? 'Normal rail width' : 'Wide: half the window',
            rail.toggleWide,
            false,
            'wide',
          )}
        {/if}
        {@render toolButton(
          'window',
          'Open in dedicated window',
          () => void run(openSandboxWindow),
          view === 'invalid',
          'window',
        )}
        {@render toolButton(
          'external',
          'Open in external browser',
          () => void run(openSandboxExternally),
          view === 'invalid',
          'external',
        )}
        {#if sandbox.displayMode !== 'window'}
          {#if connected}
            {@render toolButton('disconnect', 'Disconnect (frees memory)', () => disconnect(), false, 'disconnect')}
          {:else}
            {@render toolButton('connect', 'Connect', () => void connect(), view === 'invalid', 'connect')}
          {/if}
        {/if}
        {#if context.openSettings}
          {@render toolButton(
            'settings',
            'Manage sandboxes in Settings',
            () => context.openSettings?.('sandboxes'),
            false,
            'settings',
          )}
        {/if}
      </div>
    </div>

    {#if actionError}
      <p class="iris-tint-err mx-2 mt-2 rounded-lg px-3 py-2 text-xs" role="alert">{actionError}</p>
    {/if}

    {#if view === 'frame' && frameUrl}
      <div class="relative min-h-0 flex-1" data-sandbox-view="frame">
        {#if !frameLoaded}
          <p
            class="pointer-events-none absolute inset-x-0 top-6 z-10 text-center text-xs iris-dim"
            role="status"
          >
            Loading the sandbox…
          </p>
        {/if}
        {#key `${sandbox.id}|${frameUrl}|${reloadCount}`}
          <iframe
            class="absolute inset-0 h-full w-full border-0"
            title="{sandbox.name} (browser sandbox)"
            src={frameUrl}
            sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-downloads allow-pointer-lock"
            allow="clipboard-read; clipboard-write; fullscreen; autoplay"
            referrerpolicy="no-referrer"
            data-sandbox-frame
            onload={() => (frameLoaded = true)}
          ></iframe>
        {/key}
      </div>
    {:else if view === 'checking'}
      {@render notice('Checking the sandbox…', `Testing ${sandbox.url} before showing it.`, 'checking')}
    {:else if view === 'window'}
      {@render notice(
        `${sandbox.name} opens in its own window`,
        live?.outcome === 'reachable' && live.displayMode === 'window'
          ? live.message
          : 'This sandbox is set to open in a window of its own instead of inside the rail.',
        'window',
      )}
    {:else if view === 'blocked'}
      {@render notice(
        `${sandbox.name} cannot be shown inside the rail`,
        gate?.message ?? 'This sandbox refuses to be shown inside another app.',
        'blocked',
      )}
    {:else if view === 'unreachable'}
      {@render notice(
        `${sandbox.name} is not answering`,
        gate?.message ?? 'Nothing answered at this address.',
        'unreachable',
      )}
    {:else if view === 'disconnected'}
      {@render notice(
        'Disconnected',
        'Nothing is loaded and the sandbox uses no memory in Iris. It keeps running where it is hosted.',
        'disconnected',
      )}
    {:else}
      {@render notice(
        'This sandbox has no usable address',
        'Its saved address is not an http:// or https:// address. Edit it in Settings → Sandboxes.',
        'invalid',
      )}
    {/if}

    <div class="iris-hairline-t flex shrink-0 flex-wrap items-center gap-x-3 gap-y-0.5 px-2 py-1 text-scaled-[10.5px] iris-dim">
      <span class="min-w-0 flex-1 select-text truncate font-mono" title={sandbox.url}>{sandbox.url}</span>
      {#if sandbox.displayMode !== 'window'}
        <label class="inline-flex shrink-0 cursor-pointer items-center gap-1.5">
          <input type="checkbox" class="h-3 w-3" data-sandbox-keep-alive bind:checked={keepAlive} />
          Keep connected when I switch tabs
        </label>
      {/if}
    </div>
  {/if}
</div>

<script lang="ts">
  import { onMount } from 'svelte';
  import {
    EXTENSIONS_LOADING_NOTE,
    EXTENSIONS_RELOAD_NOTE,
    describeExtensionChange,
    extensionStatus,
    type BrowserExtension,
    type BrowserExtensionChange,
    type ExtensionAction,
    type ExtensionChangeSummary,
    type ExtensionSource,
  } from '../browserExtensions';
  import {
    addBrowserExtension,
    listBrowserExtensions,
    removeBrowserExtension,
    setBrowserExtensionEnabled,
  } from '../browserExtensionsIpc';
  import { browserErrorText } from '../browserPaneIpc';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';

  /**
   * "Extensions" inside Settings → Browser: the extensions the user added to the Browser
   * tab. Add one from an unpacked folder or a `.zip`, switch it on and off, remove it.
   *
   * Nothing here starts the page's engine: the list is read from disk. A change that alters
   * what the engine loads reloads the page when one is open, and the result line says so.
   */
  let {
    /** How often the list is read again while the engine's answer is out. */
    pollMs = 2000,
  }: { pollMs?: number } = $props();

  let extensions = $state<BrowserExtension[] | null>(null);
  /**
   * The engine has not answered for every extension yet. The backend says so on every read,
   * so the note is there again when Settings is reopened, and the list is read again until
   * the engine has answered or is closed. Nothing is read while it is not pending.
   */
  let loadPending = $state(false);
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  /** Why the last read of the list while pending failed; the reads go on. */
  let refreshError = $state<string | null>(null);
  let failedReads = 0;
  /** Set when Settings is closed: nothing that is still answering may start a timer then. */
  let gone = false;
  let loadError = $state<string | null>(null);
  /** What is running: adding from a source, or a change of one extension. */
  let busy = $state<{ kind: 'add'; source: ExtensionSource } | { kind: 'row'; id: string } | null>(null);
  let result = $state<(ExtensionChangeSummary & { error?: boolean }) | null>(null);

  const list = $derived(extensions ?? []);

  function watch(pending: boolean) {
    if (pollTimer) clearTimeout(pollTimer);
    pollTimer = null;
    if (gone) return;
    loadPending = pending;
    if (!pending) {
      failedReads = 0;
      refreshError = null;
      return;
    }
    // Reads that fail are spaced out, up to sixteen times the usual wait.
    pollTimer = setTimeout(readAgain, pollMs * 2 ** Math.min(failedReads, 4));
  }

  async function readAgain() {
    pollTimer = null;
    if (gone) return;
    // A change that is running answers with its own list.
    if (busy) return watch(true);
    try {
      const found = await listBrowserExtensions();
      if (gone) return;
      if (busy) return watch(true);
      failedReads = 0;
      refreshError = null;
      extensions = found.extensions;
      watch(found.loadPending);
    } catch (err) {
      if (gone) return;
      // The engine's answer is still out: keep the note, say what happened, try again.
      failedReads += 1;
      refreshError = browserErrorText(err, 'The list could not be read.');
      watch(true);
    }
  }

  onMount(() => {
    listBrowserExtensions()
      .then((found) => {
        if (gone) return;
        extensions = found.extensions;
        watch(found.loadPending);
      })
      .catch((err) => {
        if (gone) return;
        loadError = browserErrorText(err, 'The extensions could not be loaded.');
      });
    return () => {
      gone = true;
      if (pollTimer) clearTimeout(pollTimer);
      pollTimer = null;
    };
  });

  function finish(action: ExtensionAction, change: BrowserExtensionChange) {
    if (gone) return;
    extensions = change.extensions;
    failedReads = 0;
    refreshError = null;
    watch(change.loadUnconfirmed);
    loadError = null;
    result = describeExtensionChange(action, change);
  }

  function fail(err: unknown, fallback: string) {
    result = { tone: 'warn', error: true, text: browserErrorText(err, fallback) };
  }

  async function add(source: ExtensionSource) {
    if (busy) return;
    busy = { kind: 'add', source };
    result = null;
    try {
      const change = await addBrowserExtension(source);
      // Null: the dialog was closed without choosing anything.
      if (change) finish('added', change);
    } catch (err) {
      fail(err, 'The extension could not be added.');
    } finally {
      busy = null;
    }
  }

  async function toggle(extension: BrowserExtension) {
    if (busy) return;
    busy = { kind: 'row', id: extension.id };
    result = null;
    const enabled = !extension.enabled;
    try {
      finish(enabled ? 'enabled' : 'disabled', await setBrowserExtensionEnabled(extension.id, enabled));
    } catch (err) {
      fail(err, 'The extension could not be switched.');
    } finally {
      busy = null;
    }
  }

  async function remove(extension: BrowserExtension, opener: HTMLElement) {
    if (busy) return;
    const confirmed = await confirmDialog({
      title: 'Remove extension?',
      message: `Remove ${quoteSubject(extension.name, 'this extension')} from the Browser tab?`,
      detail:
        'The copy of it in the Iris data directory is deleted. Anything it saved in the Browser tab’s ' +
        'own data, such as its settings or a sign-in, may stay there. ' +
        // Only an extension that is switched on is loaded, so only its removal reloads the page.
        (extension.enabled
          ? 'The page that is open in the Browser tab restarts, which ends sign-ins that only last until the browser closes. '
          : '') +
        'The folder or archive you added it from is not touched.',
      confirmLabel: 'Remove',
      destructive: true,
      returnFocus: opener,
    });
    if (!confirmed || busy) return;
    busy = { kind: 'row', id: extension.id };
    result = null;
    try {
      finish('removed', await removeBrowserExtension(extension.id));
    } catch (err) {
      fail(err, 'The extension could not be removed.');
    } finally {
      busy = null;
    }
  }
</script>

<section class="space-y-3 pt-2" aria-labelledby="browser-extensions-heading" data-browser-extensions>
  <div class="iris-card px-4 py-3.5">
    <div class="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
      <div class="min-w-[12rem] flex-1">
        <h3 id="browser-extensions-heading" class="text-[13px] font-medium iris-ink">Extensions</h3>
        <p class="mt-0.5 text-xs leading-relaxed iris-muted">
          The Browser tab starts without extensions, and Iris never downloads one. Add your own
          from an unpacked extension folder (the one that holds <span class="font-mono">manifest.json</span>)
          or from a .zip of it. Iris keeps a copy in its data directory.
        </p>
        <p class="mt-1.5 text-xs leading-relaxed iris-dim" data-browser-extensions-reload-note>
          {EXTENSIONS_RELOAD_NOTE}
        </p>
      </div>
      <div class="flex shrink-0 flex-wrap items-center gap-1.5" role="group" aria-label="Add extension">
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={busy !== null || extensions === null}
          data-browser-extension-add="folder"
          onclick={() => void add('folder')}
        >
          {busy?.kind === 'add' && busy.source === 'folder' ? 'Adding…' : 'Add extension from folder'}
        </button>
        <button
          type="button"
          class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={busy !== null || extensions === null}
          data-browser-extension-add="zip"
          onclick={() => void add('zip')}
        >
          {busy?.kind === 'add' && busy.source === 'zip' ? 'Adding…' : 'Add from .zip'}
        </button>
      </div>
    </div>
  </div>

  {#if loadError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert" data-browser-extensions-load-error>
      {loadError}
    </p>
  {:else if extensions === null}
    <p class="text-xs iris-dim" role="status">Loading…</p>
  {:else if list.length === 0}
    <p class="iris-card-subtle rounded-lg px-4 py-3 text-xs iris-muted" data-browser-extensions-empty>
      No extensions added.
    </p>
  {/if}

  {#each list as extension (extension.id)}
    {@const working = busy?.kind === 'row' && busy.id === extension.id}
    {@const status = extensionStatus(extension)}
    <div class="iris-card px-4 py-3.5" data-browser-extension={extension.id}>
      <div class="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
        <div class="min-w-0 flex-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="truncate text-[13px] font-medium iris-ink" data-browser-extension-name>
              {extension.name}
            </span>
            {#if extension.version}
              <span class="iris-pill px-1.5 py-0.5 text-[10px] iris-dim" data-browser-extension-version>
                {extension.version}
              </span>
            {/if}
          </div>
          {#if extension.description}
            <div class="mt-1 break-words text-[11px] leading-relaxed iris-muted">{extension.description}</div>
          {/if}
          {#if status}
            <div
              class="mt-1 break-words text-[11px] leading-relaxed {extension.problem ? 'iris-tint-warn rounded-md px-2 py-1' : 'iris-dim'}"
              data-browser-extension-status={extension.problem ? 'problem' : 'ok'}
            >
              {status}
            </div>
          {/if}
        </div>
        <div class="flex shrink-0 flex-wrap items-center gap-1.5">
          <button
            type="button"
            role="switch"
            aria-checked={extension.enabled}
            aria-label="{extension.name}: enabled"
            class="px-3 py-1 text-xs disabled:opacity-50 {extension.enabled ? 'iris-control-active font-medium' : 'iris-control'}"
            disabled={busy !== null}
            data-browser-extension-toggle
            onclick={() => void toggle(extension)}
          >
            {working ? 'Working…' : extension.enabled ? 'On' : 'Off'}
          </button>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
            disabled={busy !== null}
            data-browser-extension-remove
            onclick={(e) => void remove(extension, e.currentTarget)}
          >
            Remove
          </button>
        </div>
      </div>
    </div>
  {/each}

  {#if loadPending}
    <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs leading-relaxed" role="status" data-browser-extensions-loading>
      {EXTENSIONS_LOADING_NOTE}
      {#if refreshError}
        <span data-browser-extensions-loading-error>
          Reading the list again failed ({refreshError.replace(/[.\s]+$/, '')}). Iris keeps trying.
        </span>
      {/if}
    </p>
  {/if}

  {#if result}
    <p
      class="{result.error ? 'iris-tint-err' : result.tone === 'warn' ? 'iris-tint-warn' : 'iris-tint-ok'} rounded-lg px-3 py-2 text-xs leading-relaxed"
      role={result.error ? 'alert' : 'status'}
      data-browser-extensions-result={result.error ? 'error' : result.tone}
    >
      {result.text}
    </p>
  {/if}
</section>

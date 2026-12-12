<script lang="ts">
  import { onMount } from 'svelte';
  import BrowserExtensionsSection from './BrowserExtensionsSection.svelte';
  import { browserUnavailable } from '../browserPane';
  import {
    browserClearData,
    browserDesktopRuntime,
    browserErrorText,
    browserSupport,
    type BrowserSupport,
  } from '../browserPaneIpc';
  import { confirmDialog } from '../confirmDialog.svelte';
  import BrowserImportEntry from './BrowserImportEntry.svelte';
  import SettingRow from './SettingRow.svelte';

  /**
   * "Browser": settings of the Browser tab of the workspace rail.
   *
   * It does not use the shared section props: what it shows comes from the pane's own
   * commands, and nothing here is stored in the `ui` section of the config file. Nothing
   * runs while Settings is closed, and opening this page does not start the page's engine.
   */
  const desktop = browserDesktopRuntime();

  let support = $state<BrowserSupport | null>(null);
  let loadError = $state<string | null>(null);
  const unavailable = $derived(browserUnavailable(desktop, support));

  let clearing = $state(false);
  let clearResult = $state<{ ok: boolean; text: string } | null>(null);
  let clearButton = $state<HTMLButtonElement | null>(null);

  onMount(() => {
    if (!desktop) return;
    browserSupport()
      .then((answer) => (support = answer))
      .catch((err) => (loadError = browserErrorText(err, 'The Browser settings could not be loaded.')));
  });

  async function clearBrowsingData() {
    if (clearing) return;
    const confirmed = await confirmDialog({
      title: 'Clear browsing data?',
      message: 'Every site you signed in to in the Browser tab is signed out.',
      detail: 'Cookies, site storage and the cache of the Browser tab are deleted. This cannot be undone.',
      confirmLabel: 'Clear browsing data',
      destructive: true,
      returnFocus: clearButton ?? undefined,
    });
    if (!confirmed) return;
    clearing = true;
    clearResult = null;
    try {
      await browserClearData();
      clearResult = { ok: true, text: 'Browsing data cleared. Every site is signed out.' };
    } catch (err) {
      clearResult = { ok: false, text: browserErrorText(err, 'Browsing data could not be cleared.') };
    } finally {
      clearing = false;
    }
  }
</script>

{#if unavailable}
  <div class="iris-card px-4 py-3.5" data-browser-settings="unavailable">
    <div class="text-[13px] font-medium iris-ink">{unavailable.title}</div>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">{unavailable.detail}</p>
  </div>
{:else if loadError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
{:else}
  <div class="iris-card px-4 py-3.5" data-browser-settings="about">
    <div class="text-[13px] font-medium iris-ink">A browser of its own</div>
    <p class="mt-0.5 text-xs leading-relaxed iris-muted">
      The Browser tab keeps its sign-ins, cookies and cache in a folder of its own. Nothing is
      shared with the rest of Iris or with your own browser, and a site you sign in to there
      stays signed in after Iris restarts. Downloads are not saved: a page that starts one is
      told no, and you can open it in your system browser instead.
    </p>
    {#if support}
      <p
        class="iris-card-subtle mt-2 select-text break-all rounded-lg px-3 py-2 font-mono text-[11px] iris-muted"
        data-browser-data-dir
      >
        {support.dataDir}
      </p>
    {/if}
  </div>

  <!--
    MOUNT POINT (import sign-ins). The sign-in import slice adds one element here: its
    "Import sign-ins" entry, a `SettingRow` with a button that opens its own dialog.
  -->
  <BrowserImportEntry />

  <SettingRow
    label="Clear browsing data"
    description="Signs you out of every site in the Browser tab and deletes its cookies, site storage and cache."
  >
    <button
      type="button"
      class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={clearing || !support}
      data-browser-clear
      bind:this={clearButton}
      onclick={clearBrowsingData}
    >
      {clearing ? 'Clearing…' : 'Clear browsing data'}
    </button>
  </SettingRow>
  {#if clearResult}
    <p
      class="{clearResult.ok ? 'iris-tint-ok' : 'iris-tint-err'} rounded-lg px-3 py-2 text-xs"
      role={clearResult.ok ? 'status' : 'alert'}
      data-browser-clear-result={clearResult.ok ? 'ok' : 'error'}
    >
      {clearResult.text}
    </p>
  {/if}

  <!--
    Extensions: the list, Add extension, on and off, remove. Clear browsing data above
    deletes the engine's profile only, so extension folders kept beside it stay in place.
  -->
  <BrowserExtensionsSection />
{/if}

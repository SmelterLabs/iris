<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { formatBytes } from '../../attachments';
  import { confirmDialog } from '../../confirmDialog.svelte';
  import {
    checkAppUpdates,
    deleteBrowserLeftovers,
    getBrowserLeftovers,
    getDeployStatus,
    getDiagnosticsSummary,
    openConfigFolder,
    openExternalUrl,
    type BrowserLeftovers,
  } from '../../ipc';
  import { formatAppVersion } from '../../statusBar';
  import { viewport } from '../../compactViewport.svelte';
  import { isTauriRuntime } from '../../transport';
  import type { UpdateChannel, UpdateCheckResult } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import { formatBuildCommit, formatBuildStamp } from '../options';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, app, onUiChange, onOpenUpdate }: SettingsSectionProps = $props();
  const build = $derived(formatAppVersion(app));

  const channelChoices: ReadonlyArray<{ value: UpdateChannel; label: string; title: string }> = [
    { value: 'stable', label: 'Stable', title: 'Tagged releases (default).' },
    { value: 'main', label: 'Main', title: 'Newest changes, less tested.' },
  ];

  // Data of the Browser tab that earlier versions had. Null while there is none: no row then.
  let leftovers = $state<BrowserLeftovers | null>(null);
  let deleting = $state(false);
  let leftoversResult = $state<{ ok: boolean; text: string } | null>(null);
  let deleteButton = $state<HTMLButtonElement | null>(null);

  onMount(() => {
    getBrowserLeftovers().then((found) => (leftovers = found), () => {});
  });

  async function handleDeleteLeftovers() {
    if (deleting || !leftovers) return;
    const confirmed = await confirmDialog({
      title: 'Delete the old Browser tab data?',
      message: 'The sign-ins, site data and extensions of the Browser tab that earlier versions of Iris had are deleted.',
      detail: 'Your usual browser is not affected. This cannot be undone.',
      confirmLabel: 'Delete data',
      destructive: true,
      returnFocus: deleteButton ?? undefined,
    });
    if (!confirmed) return;
    deleting = true;
    leftoversResult = null;
    try {
      await deleteBrowserLeftovers();
      leftoversResult = { ok: true, text: 'The old Browser tab data was deleted.' };
    } catch (err) {
      leftoversResult = { ok: false, text: err instanceof Error ? err.message : String(err) };
    }
    // Ask again instead of assuming: a file in use can leave a part behind.
    leftovers = await getBrowserLeftovers().catch(() => leftovers);
    deleting = false;
  }

  let opening = $state(false);
  let openError = $state<string | null>(null);
  let copyingDiagnostics = $state(false);
  let diagnosticsCopied = $state(false);
  let diagnosticsError = $state<string | null>(null);
  let diagnosticsCopiedTimer: ReturnType<typeof setTimeout> | null = null;

  let checking = $state(false);
  let updating = $state(false);
  let updateCheck = $state<UpdateCheckResult | null>(null);
  let updateError = $state<string | null>(null);
  let updateNotice = $state<string | null>(null);
  let buildPollTimer: ReturnType<typeof setInterval> | null = null;

  function stopBuildPoll() {
    if (buildPollTimer) {
      clearInterval(buildPollTimer);
      buildPollTimer = null;
    }
  }

  function startBuildPoll() {
    stopBuildPoll();
    buildPollTimer = setInterval(async () => {
      try {
        const status = await getDeployStatus();
        if (status.buildingApp) {
          updateNotice = status.buildStage ?? 'Building & restarting Iris…';
        } else if (status.lastError) {
          stopBuildPoll();
          updating = false;
          updateNotice = null;
          updateError = status.lastError;
        } else {
          stopBuildPoll();
          updating = false;
        }
      } catch {
        // App may already be exiting to relaunch
      }
    }, 1500);
  }

  onDestroy(() => {
    stopBuildPoll();
    if (diagnosticsCopiedTimer) clearTimeout(diagnosticsCopiedTimer);
  });

  async function runCheck(channel: UpdateChannel) {
    checking = true;
    updateError = null;
    if (!updating) updateNotice = null;
    try {
      const [checkRes, deploy] = await Promise.all([
        checkAppUpdates(channel),
        getDeployStatus().catch(() => null),
      ]);
      updateCheck = checkRes;
      if (deploy?.buildingApp) {
        updating = true;
        updateNotice = deploy.buildStage ?? 'Building & restarting Iris…';
        startBuildPoll();
      }
    } catch (err) {
      updateCheck = null;
      updateError = err instanceof Error ? err.message : String(err);
    } finally {
      checking = false;
    }
  }

  $effect(() => {
    void runCheck(ui.updateChannel);
  });

  async function handleChannelChange(next: UpdateChannel) {
    if (next === ui.updateChannel || updating) return;
    await onUiChange({ updateChannel: next });
  }

  function handleOpenUpdate() {
    if (updating || !onOpenUpdate) return;
    onOpenUpdate(updateCheck);
  }

  async function handleOpenFolder() {
    opening = true;
    openError = null;
    try {
      await openConfigFolder();
    } catch (err) {
      openError = err instanceof Error ? err.message : String(err);
    } finally {
      opening = false;
    }
  }

  async function writeClipboard(text: string): Promise<void> {
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return;
    }
    if (typeof document !== 'undefined' && typeof document.execCommand === 'function') {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.appendChild(area);
      area.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(area);
      if (ok) return;
    }
    throw new Error(
      'Could not access the clipboard in this browser. Open Iris over HTTPS or copy from the desktop app.',
    );
  }

  const REPORT_URL = 'https://github.com/SmelterLabs/iris/issues/new/choose';

  async function handleCopyDiagnostics() {
    if (copyingDiagnostics) return;
    copyingDiagnostics = true;
    diagnosticsError = null;
    diagnosticsCopied = false;
    try {
      const text = await getDiagnosticsSummary();
      await writeClipboard(text);
      diagnosticsCopied = true;
      if (diagnosticsCopiedTimer) clearTimeout(diagnosticsCopiedTimer);
      diagnosticsCopiedTimer = setTimeout(() => {
        diagnosticsCopied = false;
      }, 2500);
    } catch (err) {
      diagnosticsError = err instanceof Error ? err.message : String(err);
    } finally {
      copyingDiagnostics = false;
    }
  }
</script>

<SettingGroup title="Iris app">
  <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-2 px-4 py-3.5 text-xs">
    <dt class="iris-muted">App version</dt>
    <dd class="font-mono iris-text">
      {build.version}
      {#if build.aheadLine}
        <span class="font-sans iris-muted">({build.aheadLine})</span>
      {/if}
    </dd>
    <dt class="iris-muted">Build commit</dt>
    <dd class="font-mono iris-text" title={formatBuildStamp(app.buildSha)}>
      {formatBuildCommit(app.buildSha)}
    </dd>
    <dt class="iris-muted">Build date</dt>
    <dd class="font-mono iris-text">{formatBuildStamp(app.buildDate)}</dd>
  </dl>
</SettingGroup>

<SettingGroup title="Updates">
  <SettingRow
    label="Update channel"
    description={ui.updateChannel === 'main'
      ? 'Main: newest changes, less tested.'
      : 'Stable: tagged releases. Main has the newest changes and is less tested.'}
  >
    <ChoiceGroup
      label="Update channel"
      value={ui.updateChannel}
      choices={channelChoices}
      disabled={updating}
      onChange={(next) => void handleChannelChange(next)}
    />
  </SettingRow>

  <SettingRow
    label="Status"
    description={updating
      ? (updateNotice ?? 'Updating Iris…')
      : checking
        ? 'Checking for updates…'
        : updateCheck
          ? updateCheck.summary
          : 'Click Check to look for updates.'}
  >
    <button
      type="button"
      class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={checking || updating}
      onclick={() => runCheck(ui.updateChannel)}
    >
      {checking ? 'Checking…' : 'Check'}
    </button>
    <button
      type="button"
      class="iris-btn-primary inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium disabled:opacity-60"
      disabled={checking || updating || !updateCheck?.updateAvailable || !onOpenUpdate}
      onclick={handleOpenUpdate}
    >
      {#if updating}
        <span
          class="inline-block h-3 w-3 animate-spin rounded-full border-2 border-current border-t-transparent"
          aria-hidden="true"
        ></span>
        <span>Updating…</span>
      {:else}
        <span>Update</span>
      {/if}
    </button>
    {#snippet below()}
      {#if updateCheck?.gatewayRestartNeeded || updateCheck?.pluginChanged}
        <p class="iris-card-subtle rounded-lg px-3 py-2 text-xs iris-text">
          This update also needs your local Hermes gateway to restart. Select <strong>Update</strong>
          to see what happens to active runs.
        </p>
      {/if}
      {#if updateNotice && !updating}
        <p class="iris-card-subtle mt-2 rounded-lg px-3 py-2 text-xs iris-text">{updateNotice}</p>
      {/if}
      {#if updateError}
        <p class="iris-tint-err mt-2 rounded-lg px-3 py-2 text-xs" role="alert">{updateError}</p>
      {/if}
    {/snippet}
  </SettingRow>
</SettingGroup>

<SettingGroup title="Storage">
  <SettingRow
    label="Configuration file"
    description="Gateways, agents, projects and settings. Gateway keys stay in the system credential store."
  >
    {#if isTauriRuntime() || !viewport.compact}
      <button
        type="button"
        class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
        disabled={opening}
        onclick={handleOpenFolder}
      >
        Open containing folder
      </button>
    {:else}
      <span class="text-xs iris-muted">On the computer Iris runs on</span>
    {/if}
    {#snippet below()}
      <p class="iris-card-subtle select-text break-all px-3 py-2 font-mono text-xs iris-muted">
        {app.configPath}
      </p>
      {#if openError}
        <p class="iris-tint-err mt-2 rounded-lg px-3 py-2 text-xs" role="alert">{openError}</p>
      {/if}
    {/snippet}
  </SettingRow>

  <SettingRow
    label="Diagnostics"
    description="Copy the diagnostics, then paste them into your report on GitHub (needs a free account). They hold the version, platform, connection modes and recent log lines, without gateway addresses, keys and file paths."
  >
    <button
      type="button"
      class="iris-control px-3 py-1.5 text-xs"
      data-report-problem
      onclick={() => void openExternalUrl(REPORT_URL).catch((err) => (diagnosticsError = String(err)))}
    >
      Report a problem
    </button>
    <button
      type="button"
      class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
      disabled={copyingDiagnostics}
      onclick={handleCopyDiagnostics}
    >
      {copyingDiagnostics ? 'Copying…' : diagnosticsCopied ? 'Copied!' : 'Copy diagnostics'}
    </button>
    {#snippet below()}
      {#if diagnosticsError}
        <p class="iris-tint-err mt-2 rounded-lg px-3 py-2 text-xs" role="alert">{diagnosticsError}</p>
      {/if}
    {/snippet}
  </SettingRow>

  {#if leftovers}
    <SettingRow
      label="Old Browser tab data"
      description="Earlier versions of Iris had a Browser tab. Its sign-ins, site data and extensions are still on this computer ({formatBytes(
        leftovers.bytes,
      )}) and are no longer used."
    >
      <button
        bind:this={deleteButton}
        type="button"
        class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
        disabled={deleting}
        onclick={handleDeleteLeftovers}
      >
        {deleting ? 'Deleting…' : 'Delete data…'}
      </button>
      {#snippet below()}
        {#if leftovers}
          <p class="iris-card-subtle select-text break-all px-3 py-2 font-mono text-xs iris-muted">
            {leftovers.path}
          </p>
        {/if}
      {/snippet}
    </SettingRow>
  {/if}
</SettingGroup>

{#if leftoversResult}
  <p
    class="{leftoversResult.ok ? 'iris-tint-ok' : 'iris-tint-err'} rounded-lg px-3 py-2 text-xs"
    role={leftoversResult.ok ? 'status' : 'alert'}
  >
    {leftoversResult.text}
  </p>
{/if}

<script lang="ts">
  import { onDestroy } from 'svelte';
  import {
    applyAppUpdate,
    checkAppUpdates,
    getDeployStatus,
    openConfigFolder,
    openExternalUrl,
  } from '../../ipc';
  import type { UpdateChannel, UpdateCheckResult } from '../../types';
  import { formatBuildCommit, formatBuildStamp } from '../options';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, app, onUiChange }: SettingsSectionProps = $props();

  let opening = $state(false);
  let openError = $state<string | null>(null);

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

  onDestroy(stopBuildPoll);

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

  async function handleUpdateNow() {
    if (updating) return;
    updating = true;
    updateError = null;
    updateNotice = 'Starting update…';
    let keepUpdating = false;
    try {
      const result = await applyAppUpdate(ui.updateChannel);
      if (result.action === 'open_url' && result.url) {
        await openExternalUrl(result.url);
      }
      updateNotice = result.message;
      if (
        result.action === 'rebuilding_app' ||
        result.action === 'already_in_progress' ||
        result.action === 'installer_launched'
      ) {
        keepUpdating = true;
        if (result.action !== 'installer_launched') {
          startBuildPoll();
        }
      }
    } catch (err) {
      updateNotice = null;
      updateError = err instanceof Error ? err.message : String(err);
    } finally {
      if (!keepUpdating) {
        updating = false;
      }
    }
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
</script>

<div class="iris-card px-4 py-3.5">
  <div class="text-[13px] font-medium iris-ink">Iris app</div>
  <dl class="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-xs">
    <dt class="iris-muted">App version</dt>
    <dd class="font-mono iris-text">
      v{app.appVersion}{#if app.commitsAheadOfTag && app.commitsAheadOfTag > 0}+{app.commitsAheadOfTag}
        <span class="font-sans iris-muted">
          ({app.commitsAheadOfTag} commit{app.commitsAheadOfTag === 1 ? '' : 's'} ahead of {app.latestTag ?? `v${app.appVersion}`})
        </span>
      {/if}
    </dd>
    <dt class="iris-muted">Build commit</dt>
    <dd class="font-mono iris-text" title={formatBuildStamp(app.buildSha)}>
      {formatBuildCommit(app.buildSha)}
    </dd>
    <dt class="iris-muted">Build date</dt>
    <dd class="font-mono iris-text">{formatBuildStamp(app.buildDate)}</dd>
  </dl>
</div>

<div class="iris-card space-y-3 px-4 py-3.5">
  <div class="text-[13px] font-medium iris-ink">Updates</div>

  <SettingRow
    label="Update channel"
    description={ui.updateChannel === 'main'
      ? 'Tracks the latest commits on the main branch.'
      : 'Receives tagged releases (default).'}
  >
    <div
      class="iris-card-subtle inline-flex items-center gap-0.5 rounded-lg p-0.5"
      role="radiogroup"
      aria-label="Update channel"
    >
      <button
        type="button"
        role="radio"
        aria-checked={ui.updateChannel === 'stable'}
        disabled={updating}
        class="rounded-md px-3 py-1 text-xs transition-colors disabled:opacity-50 {ui.updateChannel === 'stable'
          ? 'iris-pill-active font-medium iris-ink'
          : 'iris-muted hover:iris-text'}"
        onclick={() => handleChannelChange('stable')}
      >
        Stable
      </button>
      <button
        type="button"
        role="radio"
        aria-checked={ui.updateChannel === 'main'}
        disabled={updating}
        class="rounded-md px-3 py-1 text-xs transition-colors disabled:opacity-50 {ui.updateChannel === 'main'
          ? 'iris-pill-active font-medium iris-ink'
          : 'iris-muted hover:iris-text'}"
        onclick={() => handleChannelChange('main')}
      >
        Main
      </button>
    </div>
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
    <div class="flex items-center gap-2">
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
        disabled={checking || updating || !updateCheck?.updateAvailable}
        onclick={handleUpdateNow}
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
    </div>
  </SettingRow>

  {#if updateCheck?.gatewayRestartNeeded || updateCheck?.pluginChanged}
    <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs">
      This update includes changes to <code class="font-mono">iris-gateway-bridge</code> and will
      require restarting your local Hermes gateway.
    </p>
  {/if}

  {#if updateNotice && !updating}
    <p class="iris-card-subtle rounded-lg px-3 py-2 text-xs iris-text">{updateNotice}</p>
  {/if}

  {#if updateError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{updateError}</p>
  {/if}
</div>

<SettingRow
  label="Configuration file"
  description="Hosts, agents, projects and these settings are stored in this file. Gateway keys are not: they stay in the system credential store."
>
  <button
    type="button"
    class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
    disabled={opening}
    onclick={handleOpenFolder}
  >
    Open containing folder
  </button>
</SettingRow>

<p class="iris-card-subtle select-text break-all px-3 py-2 font-mono text-[11px] iris-muted">
  {app.configPath}
</p>

{#if openError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{openError}</p>
{/if}

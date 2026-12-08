<script lang="ts">
  import { openConfigFolder } from '../../ipc';
  import { formatBuildCommit, formatBuildStamp } from '../options';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { app }: SettingsSectionProps = $props();

  let opening = $state(false);
  let openError = $state<string | null>(null);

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
  <div class="text-[13px] font-medium iris-ink">Iris</div>
  <dl class="mt-2 grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-xs">
    <dt class="iris-muted">Version</dt>
    <dd class="font-mono iris-text">{app.appVersion}</dd>
    <dt class="iris-muted">Build commit</dt>
    <dd class="font-mono iris-text" title={formatBuildStamp(app.buildSha)}>
      {formatBuildCommit(app.buildSha)}
    </dd>
    <dt class="iris-muted">Build date</dt>
    <dd class="font-mono iris-text">{formatBuildStamp(app.buildDate)}</dd>
  </dl>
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

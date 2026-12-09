<script lang="ts">
  import { onMount } from 'svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import {
    accountLabel,
    emptySwitcherConfig,
    issuesByField,
    sameSwitcherConfig,
  } from '../../accountSwitcher';
  import { accountSwitcher as sw } from '../../accountSwitcherStore.svelte';
  import AccountSwitchPanel from '../../components/AccountSwitchPanel.svelte';
  import CredentialPoolPanel from '../../components/CredentialPoolPanel.svelte';
  import {
    getAccountSwitcherConfig,
    getAppBootstrap,
    removeAccountSwitcherConfig,
    saveAccountSwitcherConfig,
    validateAccountSwitcherConfig,
  } from '../../ipc';
  import type { AccountSwitcherConfig, AgentConfig, HostConfig, SwitcherConfigIssue } from '../../types';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  /**
   * Settings home of the optional account switcher: turn it on or off, point it at the
   * switcher, see the active account per provider, and switch. Switching state is the shared
   * store the header pill uses, so the two never disagree.
   */

  // Standard section props. This section loads its own data, so it reads none of them.
  const _sectionProps: SettingsSectionProps = $props();

  let loaded = $state(false);
  let loadError = $state<string | null>(null);
  let hosts = $state<HostConfig[]>([]);
  let agents = $state<AgentConfig[]>([]);
  let poolAgentId = $state<string | null>(null);
  /** What is stored in the config file; null when no switcher has been configured. */
  let saved = $state<AccountSwitcherConfig | null>(null);
  let draft = $state<AccountSwitcherConfig>(emptySwitcherConfig());
  let issues = $state<SwitcherConfigIssue[]>([]);
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  let savedNote = $state<string | null>(null);
  let confirmingRemove = $state(false);

  const fieldIssues = $derived(issuesByField(issues));
  const unsaved = $derived(!sameSwitcherConfig(draft, saved ?? emptySwitcherConfig()));
  const status = $derived(sw.status);

  function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  async function load() {
    loadError = null;
    try {
      const [config, bootstrap] = await Promise.all([getAccountSwitcherConfig(), getAppBootstrap()]);
      hosts = bootstrap.config.hosts;
      agents = bootstrap.config.agents;
      if (!poolAgentId && agents.length > 0) poolAgentId = agents[0].id;
      saved = config;
      draft = config ? { ...config } : emptySwitcherConfig();
      if (config) issues = await validateAccountSwitcherConfig(config);
    } catch (err) {
      loadError = messageOf(err);
    } finally {
      loaded = true;
    }
    await sw.refresh();
  }

  /** Validate the draft and store it. An enabled switcher is only stored when it is valid. */
  async function commit(next: AccountSwitcherConfig) {
    if (saving) return;
    draft = next;
    saving = true;
    saveError = null;
    savedNote = null;
    try {
      issues = await validateAccountSwitcherConfig(next);
      if (next.enabled && issues.length > 0) {
        if (saved?.enabled) {
          saveError = 'Not saved: the switcher is on, so its settings must be valid. Fix the marked fields or turn it off first.';
        } else {
          // Keep what was typed as a draft, switched off.
          draft = { ...next, enabled: false };
          saved = await saveAccountSwitcherConfig(draft);
          saveError = 'The switcher stays off until the marked fields are fixed.';
        }
        return;
      }
      saved = await saveAccountSwitcherConfig(next);
      draft = { ...saved };
      savedNote = 'Saved.';
      await sw.refresh();
    } catch (err) {
      saveError = messageOf(err);
    } finally {
      saving = false;
    }
  }

  async function handleRemove() {
    saving = true;
    saveError = null;
    savedNote = null;
    try {
      await removeAccountSwitcherConfig();
      saved = null;
      draft = emptySwitcherConfig();
      issues = [];
      confirmingRemove = false;
      savedNote = 'Account switcher configuration removed.';
      await sw.refresh();
    } catch (err) {
      saveError = messageOf(err);
    } finally {
      saving = false;
    }
  }

  onMount(() => {
    void load();
  });
</script>

{#if !loaded}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">Loading account switcher settings…</div>
{:else}
  {#if loadError}
    <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
  {/if}

  <div class="iris-card space-y-3 p-4">
    <div>
      <h3 class="text-xs font-semibold iris-ink">Hermes native credential pools</h3>
      <p class="mt-0.5 text-[11px] leading-relaxed iris-dim">
        Switch active accounts live across any configured host and profile with no gateway restart,
        or clear rate-limit cooldowns. Requires <code class="iris-ink">iris-gateway-bridge</code>
        v0.5.0+ on the target host.
      </p>
    </div>
    <CredentialPoolPanel
      {agents}
      selectedAgentId={poolAgentId}
      onSelectAgent={(id) => (poolAgentId = id)}
    />
  </div>

  <SettingRow
    label="Legacy local account switcher"
    description="Optional. Connects Iris to a standalone local account switcher script installed on this computer. Prefer Hermes native credential pools above once your accounts are pooled."
  >
    <button
      type="button"
      role="switch"
      aria-checked={draft.enabled}
      aria-label="Account switcher"
      disabled={saving || sw.busy}
      class="px-3 py-1.5 text-xs disabled:opacity-50 {draft.enabled
        ? 'iris-control-active font-medium'
        : 'iris-control'}"
      onclick={() => void commit({ ...draft, enabled: !draft.enabled })}
    >
      {draft.enabled ? 'On' : 'Off'}
    </button>
  </SettingRow>

  <div class="iris-card space-y-3.5 px-4 py-3.5">
    <div>
      <div class="text-[13px] font-medium iris-ink">Where the switcher is</div>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        Each field is checked and saved when you leave it. Nothing here is a secret; account
        logins stay inside the switcher.
      </p>
    </div>

    <div class="space-y-1">
      <label for="accounts-python" class="text-[11px] font-medium iris-muted">Python interpreter</label>
      <input
        id="accounts-python"
        type="text"
        spellcheck="false"
        autocomplete="off"
        placeholder="python, or the full path to the interpreter the switcher uses"
        class="iris-input w-full px-2.5 py-2 font-mono text-xs disabled:opacity-50"
        value={draft.pythonPath}
        disabled={saving || sw.busy}
        aria-invalid={fieldIssues.pythonPath ? 'true' : undefined}
        aria-describedby={fieldIssues.pythonPath ? 'accounts-python-issue' : undefined}
        onchange={(e) => void commit({ ...draft, pythonPath: e.currentTarget.value })}
      />
      {#if fieldIssues.pythonPath}
        <p id="accounts-python-issue" class="text-[11px] iris-tint-err rounded px-2 py-1">
          {fieldIssues.pythonPath}
        </p>
      {/if}
    </div>

    <div class="space-y-1">
      <label for="accounts-dir-choose" class="text-[11px] font-medium iris-muted">Switcher folder</label>
      <FolderChooser
        host={null}
        path={draft.dashboardDir}
        idPrefix="accounts-dir"
        emptyText="Folder that contains the account switcher"
        pickerTitle="Choose the account switcher folder"
        showStatus={false}
        disabled={saving || sw.busy}
        onChange={(folder) => void commit({ ...draft, dashboardDir: folder })}
      />
      {#if fieldIssues.dashboardDir}
        <p id="accounts-dir-issue" class="text-[11px] iris-tint-err rounded px-2 py-1">
          {fieldIssues.dashboardDir}
        </p>
      {/if}
    </div>

    <div class="space-y-1">
      <label for="accounts-host" class="text-[11px] font-medium iris-muted">Gateway host it controls</label>
      <select
        id="accounts-host"
        class="iris-input w-full px-2.5 py-2 text-xs disabled:opacity-50"
        value={draft.hostId ?? ''}
        disabled={saving || sw.busy}
        aria-invalid={fieldIssues.hostId ? 'true' : undefined}
        onchange={(e) => void commit({ ...draft, hostId: e.currentTarget.value || null })}
      >
        <option value="">Any host that is online</option>
        {#each hosts as host (host.id)}
          <option value={host.id}>{host.name}</option>
        {/each}
        {#if draft.hostId && !hosts.some((host) => host.id === draft.hostId)}
          <option value={draft.hostId}>{draft.hostId} (not configured)</option>
        {/if}
      </select>
      <p class="text-[11px] leading-relaxed iris-dim">
        After a switch Iris waits for this host to answer again before it reports the switch as
        finished.
      </p>
      {#if fieldIssues.hostId}
        <p class="text-[11px] iris-tint-err rounded px-2 py-1">{fieldIssues.hostId}</p>
      {/if}
    </div>

    {#if saveError}
      <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
    {:else if saving}
      <p class="text-[11px] iris-dim" role="status">Checking and saving…</p>
    {:else if savedNote}
      <p class="text-[11px] iris-dim" role="status">{savedNote}</p>
    {:else if unsaved}
      <p class="text-[11px] iris-dim">Not saved yet.</p>
    {/if}

    {#if saved}
      <div class="iris-hairline-t flex flex-wrap items-center justify-between gap-2 pt-3">
        <p class="text-[11px] iris-dim">
          Removing deletes these three fields from the Iris configuration. The switcher itself and
          its accounts are not touched.
        </p>
        {#if confirmingRemove}
          <div class="flex items-center gap-1.5">
            <span class="text-[11px] iris-muted">Remove the configuration?</span>
            <button
              type="button"
              class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
              disabled={saving || sw.busy}
              onclick={() => void handleRemove()}
            >
              Remove
            </button>
            <button
              type="button"
              class="iris-control px-3 py-1.5 text-xs"
              onclick={() => (confirmingRemove = false)}
            >
              Keep
            </button>
          </div>
        {:else}
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={saving || sw.busy}
            onclick={() => (confirmingRemove = true)}
          >
            Remove configuration…
          </button>
        {/if}
      </div>
    {/if}
  </div>

  <div class="iris-card space-y-3 px-4 py-3.5">
    <div class="flex flex-wrap items-baseline justify-between gap-2">
      <div class="text-[13px] font-medium iris-ink">Current accounts</div>
      {#if status?.configured && status.scope}
        <div class="text-[11px] iris-dim">{status.scope}</div>
      {/if}
    </div>

    {#if !saved?.enabled}
      <p class="text-xs leading-relaxed iris-muted">
        The switcher is off. Turn it on above to see and switch accounts.
      </p>
    {:else if sw.loadingStatus && !status}
      <p class="text-xs iris-muted" role="status">Reading accounts from the switcher…</p>
    {:else if !status?.configured}
      <p class="text-xs leading-relaxed iris-muted">
        The switcher did not report its accounts.
      </p>
      {#if sw.error}
        <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{sw.error}</p>
      {/if}
      <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={() => void sw.refresh()}>
        Try again
      </button>
    {:else}
      {#if status.setupNeeded}
        <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs">
          The switcher has no accounts set up yet. Finish its own setup, then choose Re-check.
        </p>
      {/if}
      <dl class="grid grid-cols-[max-content_minmax(0,1fr)] gap-x-6 gap-y-1.5 text-xs">
        <dt class="iris-muted">Claude</dt>
        <dd class="iris-text">
          <span class="font-medium iris-ink">{accountLabel(status.claude.accounts, status.claude.selected)}</span>
          <span class="iris-dim">· {status.claude.accounts.length} available</span>
        </dd>
        <dt class="iris-muted">Codex / OpenAI</dt>
        <dd class="iris-text">
          <span class="font-medium iris-ink">{accountLabel(status.codex.accounts, status.codex.selected)}</span>
          <span class="iris-dim">· {status.codex.accounts.length} available</span>
        </dd>
      </dl>
      <p class="text-[11px] leading-relaxed iris-dim">
        Switching can restart the gateway. Iris stays open, shows each step here and in the
        header, and reconnects when the gateway answers again. Running turns on that gateway are
        interrupted by a restart.
      </p>
      <AccountSwitchPanel idPrefix="settings-switch" />
    {/if}
  </div>
{/if}

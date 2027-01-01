<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { agentColorStyle } from '../../agentColor';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import ModelLabel from '../../components/ModelLabel.svelte';
  import SidebarIcon from '../../components/SidebarIcon.svelte';
  import {
    DEFAULT_COMPUTER_USE_ROUTE,
    setAgentComputerUse,
    setAgentFallbackModels,
    setAgentSubagentModel,
  } from '../../agentModels';
  import type { FolderVerdict } from '../../projectFolder';
  import type { AgentConfig } from '../../types';
  import AdvancedBlock from '../AdvancedBlock.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import WorkspaceField from '../WorkspaceField.svelte';
  import { settingsFocus, type AgentPageTab } from '../settingsFocus.svelte';
  import type { SettingsSectionProps } from '../types';
  import {
    AGENT_COLOR_PALETTE,
    isPaletteColor,
    normalizeHexColor,
    parseCommandError,
    profileChoices,
    suggestAgentColor,
    toAgentInput,
    validateAgentForm,
    type AgentForm,
    type FieldErrors,
    type WorkspaceSnapshot,
  } from '../workspace';
  import { createAgent, getWorkspace, listHostProfiles } from '../workspaceIpc';
  import AgentDetailPage from '../agents/AgentDetailPage.svelte';
  import { createAgentModelsController } from '../agents/agentModelsController.svelte';
  import { summarizeAgentRow } from '../agents/agentSummary';
  import { subagentSummary } from '../agents/hostDelegation';
  import { computerUseSummary } from '../agents/hostToolRoutes';

  /**
   * Settings → Agents: compact list grouped by gateway showing each agent's model,
   * overrides, and problems; clicking one opens its dedicated page (Models and Details).
   */
  let { ui, config, onUiChange, onOpenSection, onSubpageChange, onHeaderActionChange }: SettingsSectionProps = $props();

  const CUSTOM_FOLDER = '__custom__';

  let workspace = $state<WorkspaceSnapshot | null>(null);
  let loadError = $state<string | null>(null);
  let selectedAgentId = $state<string | null>(null);
  let activeTab = $state<AgentPageTab>('models');
  let addingAgent = $state(false);

  // Add-agent form state
  let addForm = $state<AgentForm>({ name: '', color: '', hostId: '', profile: '', defaultProject: '' });
  let addCustomColor = $state(false);
  let addProjectChoice = $state('');
  let addFolderVerdict = $state<FolderVerdict | null>(null);
  let addErrors = $state<FieldErrors>({});
  let addFormError = $state<string | null>(null);
  let addBusy = $state(false);
  let suggestedProfiles = $state<Record<string, string[]>>({});

  const hosts = $derived(
    workspace?.hosts ??
      config.hosts.map((h) => ({ id: h.id, name: h.name, baseUrl: h.baseUrl, isLocal: false })),
  );
  const agents = $derived(workspace?.agents ?? config.agents);
  const projects = $derived(workspace?.projects ?? config.projects);
  const settings = $derived(ui.agentSettings);
  const favorites = $derived(ui.favoriteModels);

  const selectedAgent = $derived(
    selectedAgentId ? (agents.find((a) => a.id === selectedAgentId) ?? null) : null,
  );

  const ctrl = createAgentModelsController({
    getSettings: () => settings,
    getFavorites: () => favorites,
    getHosts: () => hosts,
    getAgents: () => agents,
    onUiChange: (patch) => onUiChange(patch),
  });

  // One batched request per gateway when the page opens, and when new agents appear.
  const agentIds = $derived(agents.map((a) => a.id).join('\u0000'));
  $effect(() => {
    void agentIds;
    ctrl.loadPendingAgents();
  });

  onMount(() => {
    const stopPoll = ctrl.startRecoveryPolling();
    void getWorkspace()
      .then((snap) => (workspace = snap))
      .catch((err) => {
        loadError = parseCommandError(err).message;
      });
    return stopPoll;
  });

  onDestroy(() => {
    onSubpageChange?.(null);
    onHeaderActionChange?.(null);
  });

  // Deep link from sidebar ("Set default model…" or "Agent settings…") or Gateways ("Add named profile").
  $effect(() => {
    if (!settingsFocus.agentId) return;
    untrack(() => {
      const req = settingsFocus.takeAgent();
      if (!req) return;
      if (agents.some((a) => a.id === req.agentId)) {
        addingAgent = false;
        selectedAgentId = req.agentId;
        activeTab = req.tab;
      }
    });
  });

  $effect(() => {
    const requestedHostId = settingsFocus.addAgentHostId;
    if (!requestedHostId) return;
    // Wait until the requested host is present in the loaded workspace/config roster.
    if (!hosts.some((h) => h.id === requestedHostId)) {
      if (!workspace) return;
    }
    untrack(() => {
      const hostId = settingsFocus.takeAddAgentHostId();
      if (!hostId) return;
      openAddAgent(hostId);
    });
  });

  function openAgent(agentId: string, tab: AgentPageTab = 'models') {
    addingAgent = false;
    selectedAgentId = agentId;
    activeTab = tab;
  }

  function backToList() {
    const returnToId = selectedAgentId;
    selectedAgentId = null;
    void tick().then(() => {
      if (returnToId) {
        document.querySelector<HTMLElement>(`[data-agent-row="${returnToId}"]`)?.focus();
      }
    });
  }

  // Keep SettingsView's header breadcrumb & Add agent action synchronized with list vs detail view.
  $effect(() => {
    const agent = selectedAgent;
    if (agent) {
      const profileText = agent.profile?.trim() ? `${agent.profile} profile` : 'Main profile';
      onSubpageChange?.({
        crumb: 'Agents',
        title: agent.name,
        subtitle: `${ctrl.hostName(agent.hostId)} · ${profileText}`,
        color: agent.color,
        onBack: backToList,
      });
      onHeaderActionChange?.(null);
    } else {
      onSubpageChange?.(null);
      onHeaderActionChange?.({
        label: 'Add agent',
        disabled: hosts.length === 0 || addingAgent,
        title: hosts.length === 0 ? 'Add a gateway first, under Gateways' : undefined,
        onClick: () => openAddAgent(),
      });
    }
  });

  const groups = $derived(
    hosts
      .map((host) => ({ host, agents: agents.filter((a) => a.hostId === host.id) }))
      .filter((group) => group.agents.length > 0),
  );

  // --- Add agent form helpers ---
  const addHost = $derived(hosts.find((h) => h.id === addForm.hostId) ?? null);
  const addProfileOptions = $derived(
    profileChoices(suggestedProfiles[addForm.hostId] ?? [], agents, addForm.hostId),
  );
  const addHostKnowsProfiles = $derived((suggestedProfiles[addForm.hostId] ?? []).length > 0);

  async function loadProfiles(hostId: string, force = false) {
    if (!hostId) return;
    if (!force && hostId in suggestedProfiles && suggestedProfiles[hostId].length > 0) return;
    try {
      const found = await listHostProfiles(hostId);
      suggestedProfiles = { ...suggestedProfiles, [hostId]: found.profiles };
    } catch {
      suggestedProfiles = { ...suggestedProfiles, [hostId]: [] };
    }
  }

  function openAddAgent(preselectHostId?: string) {
    selectedAgentId = null;
    addErrors = {};
    addFormError = null;
    addFolderVerdict = null;
    addProjectChoice = '';
    const hostId =
      preselectHostId && hosts.some((h) => h.id === preselectHostId)
        ? preselectHostId
        : (hosts[0]?.id ?? '');
    const initial: AgentForm = {
      name: '',
      color: suggestAgentColor(agents),
      hostId,
      profile: '',
      defaultProject: '',
    };
    addForm = initial;
    addCustomColor = !isPaletteColor(initial.color);
    addingAgent = true;
    void loadProfiles(initial.hostId, true);
  }

  function closeAddAgent() {
    addingAgent = false;
    addErrors = {};
    addFormError = null;
  }

  function clearAddError(field: string) {
    if (field in addErrors) {
      const { [field]: _dropped, ...rest } = addErrors;
      addErrors = rest;
    }
  }

  function handleAddProjectChoice() {
    if (addProjectChoice === CUSTOM_FOLDER) return;
    addForm.defaultProject = projects.find((p) => p.id === addProjectChoice)?.path ?? '';
  }

  async function submitAddAgent() {
    if (addBusy) return;
    addErrors = validateAgentForm(addForm, agents, hosts, null);
    addFormError = null;
    if (Object.keys(addErrors).length > 0) return;
    if (
      addProjectChoice === CUSTOM_FOLDER &&
      addForm.defaultProject.trim() &&
      !addFolderVerdict?.canUse
    ) {
      addFormError =
        addFolderVerdict?.state === 'checking'
          ? 'The default folder is still being checked. Try again in a moment.'
          : 'Choose a default folder that exists, or set the default project to None.';
      return;
    }
    addBusy = true;
    try {
      workspace = await createAgent(toAgentInput(addForm));
      closeAddAgent();
    } catch (err) {
      const failure = parseCommandError(err);
      addErrors = failure.fields;
      addFormError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      addBusy = false;
    }
  }

  function handleAgentWorkspaceUpdated(snapshot: WorkspaceSnapshot) {
    workspace = snapshot;
  }

  function handleAgentRemoved(snapshot: WorkspaceSnapshot) {
    workspace = snapshot;
    selectedAgentId = null;
  }
</script>

{#if selectedAgent}
  {@const state = ctrl.stateOf(selectedAgent.id)}
  <AgentDetailPage
    agent={selectedAgent}
    hostName={ctrl.hostName(selectedAgent.hostId)}
    {hosts}
    {agents}
    {projects}
    {settings}
    options={state.options}
    loading={state.loading}
    loadError={state.error}
    {favorites}
    tab={activeTab}
    onTabChange={(next) => (activeTab = next)}
    onRefresh={() => void ctrl.loadAgentBatch([selectedAgent.id])}
    onToggleFavorite={ctrl.handleToggleFavorite}
    onSettingsChange={ctrl.save}
    busy={ctrl.busy}
    checking={ctrl.checking.includes(selectedAgent.id)}
    hostChain={ctrl.hostChainOf(selectedAgent.id)}
    onFallbackChange={(chain) =>
      ctrl.changeFallbacks(setAgentFallbackModels(settings, selectedAgent, chain), selectedAgent)}
    onRetry={() => ctrl.changeFallbacks(settings, selectedAgent, 'retry')}
    onAdoptHostChain={() =>
      ctrl.changeFallbacks(
        setAgentFallbackModels(settings, selectedAgent, ctrl.hostChainOf(selectedAgent.id).chain),
        selectedAgent,
        'keep',
      )}
    checkingSubagent={ctrl.checkingSubagent.includes(selectedAgent.id)}
    hostDelegation={ctrl.hostDelegationOf(selectedAgent.id)}
    onSubagentChange={(subagent) =>
      ctrl.changeSubagent(setAgentSubagentModel(settings, selectedAgent, subagent), selectedAgent)}
    onRetrySubagent={() => ctrl.changeSubagent(settings, selectedAgent, 'retry')}
    onAdoptHostSubagent={() =>
      ctrl.changeSubagent(
        setAgentSubagentModel(settings, selectedAgent, ctrl.hostDelegationOf(selectedAgent.id).defaults),
        selectedAgent,
        'keep',
      )}
    showComputerUse={ctrl.toolRoutesSupported[selectedAgent.id] ?? false}
    checkingComputerUse={ctrl.checkingComputerUse.includes(selectedAgent.id)}
    hostToolRoutes={ctrl.hostToolRoutesOf(selectedAgent.id)}
    onComputerUseChange={(route) =>
      ctrl.changeComputerUse(setAgentComputerUse(settings, selectedAgent, route), selectedAgent)}
    onRetryComputerUse={() => ctrl.changeComputerUse(settings, selectedAgent, 'retry')}
    onAdoptHostComputerUse={() =>
      ctrl.changeComputerUse(
        setAgentComputerUse(
          settings,
          selectedAgent,
          ctrl.hostToolRoutesOf(selectedAgent.id).route ?? DEFAULT_COMPUTER_USE_ROUTE,
        ),
        selectedAgent,
        'keep',
      )}
    delegationRouting={ctrl.delegationByAgent[selectedAgent.id] ?? null}
    savingDelegation={Boolean(ctrl.savingDelegation[selectedAgent.id])}
    delegationError={ctrl.delegationError[selectedAgent.id] ?? null}
    onChangeDelegationBackend={(backend) =>
      ctrl.handleChangeDelegationBackend(selectedAgent.id, backend)}
    {onOpenSection}
    onWorkspaceUpdated={handleAgentWorkspaceUpdated}
    onRemoved={handleAgentRemoved}
  />
{:else}
  <div class="space-y-5" data-agents-list>
    {#if loadError}
      <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{loadError}</p>
    {/if}

    <!-- Fallback Add agent button when mounted standalone without SettingsView's header slot -->
    {#if !onHeaderActionChange}
      <div class="flex justify-end">
        <button
          type="button"
          class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
          disabled={hosts.length === 0 || addingAgent}
          onclick={() => openAddAgent()}
        >
          Add agent
        </button>
      </div>
    {/if}

    {#if addingAgent}
      <SettingGroup title="New agent">
        <form
          class="space-y-3.5 px-4 py-4"
          onsubmit={(e) => {
            e.preventDefault();
            void submitAddAgent();
          }}
        >
          <div class="grid gap-3 sm:grid-cols-2">
            <WorkspaceField label="Name" forId="agent-new-name" error={addErrors.name}>
              <input
                id="agent-new-name"
                type="text"
                class="iris-input w-full px-2.5 py-1.5 text-xs"
                placeholder="Research"
                aria-invalid={addErrors.name ? 'true' : undefined}
                bind:value={addForm.name}
                oninput={() => clearAddError('name')}
              />
            </WorkspaceField>
            <WorkspaceField label="Gateway" forId="agent-new-host" error={addErrors.hostId}>
              <select
                id="agent-new-host"
                class="iris-input w-full px-2.5 py-1.5 text-xs"
                aria-invalid={addErrors.hostId ? 'true' : undefined}
                bind:value={addForm.hostId}
                onchange={() => {
                  clearAddError('hostId');
                  clearAddError('profile');
                  void loadProfiles(addForm.hostId);
                }}
              >
                {#each hosts as host (host.id)}
                  <option value={host.id}>{host.name}</option>
                {/each}
              </select>
            </WorkspaceField>
          </div>

          <WorkspaceField label="Color" forId="agent-new-color-custom" error={addErrors.color}>
            <div class="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Agent color">
              {#each AGENT_COLOR_PALETTE as swatch (swatch.value)}
                {@const selected = !addCustomColor && normalizeHexColor(addForm.color) === swatch.value}
                <button
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  aria-label={swatch.label}
                  title={swatch.label}
                  class="h-6 w-6 rounded-full p-0.5 {selected ? 'iris-control-active' : 'iris-control'}"
                  onclick={() => {
                    addCustomColor = false;
                    addForm.color = swatch.value;
                    clearAddError('color');
                  }}
                >
                  <span class="block h-full w-full rounded-full" style="background-color: {swatch.value};"></span>
                </button>
              {/each}
              <button
                type="button"
                role="radio"
                aria-checked={addCustomColor}
                class="{addCustomColor ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
                onclick={() => (addCustomColor = true)}
              >
                Custom
              </button>
              {#if addCustomColor}
                <input
                  type="color"
                  class="h-6 w-8 cursor-pointer rounded border-0 bg-transparent p-0"
                  aria-label="Pick a custom color"
                  value={normalizeHexColor(addForm.color) ?? '#6366f1'}
                  oninput={(e) => {
                    addForm.color = e.currentTarget.value;
                    clearAddError('color');
                  }}
                />
                <input
                  id="agent-new-color-custom"
                  type="text"
                  spellcheck="false"
                  class="iris-input w-24 px-2 py-1 font-mono text-xs"
                  placeholder="#6366f1"
                  aria-invalid={addErrors.color ? 'true' : undefined}
                  bind:value={addForm.color}
                  oninput={() => clearAddError('color')}
                />
              {/if}
            </div>
          </WorkspaceField>

          <div class="grid gap-3 sm:grid-cols-2">
            <WorkspaceField
              label="Hermes profile (optional)"
              forId="agent-new-profile"
              error={addErrors.profile}
              hint={addHostKnowsProfiles
                ? 'Leave empty for the main profile, pick one found on this gateway, or type a name.'
                : 'Leave empty for the main profile, or type the profile name as it is on the gateway.'}
            >
              <input
                id="agent-new-profile"
                type="text"
                spellcheck="false"
                autocapitalize="off"
                list="agent-new-profile-list"
                class="iris-input w-full px-2.5 py-1.5 font-mono text-xs"
                placeholder="Main profile"
                aria-invalid={addErrors.profile ? 'true' : undefined}
                bind:value={addForm.profile}
                oninput={() => clearAddError('profile')}
              />
              <datalist id="agent-new-profile-list">
                {#each addProfileOptions as name (name)}
                  <option value={name}></option>
                {/each}
              </datalist>
              {#if addProfileOptions.length > 0}
                <div class="mt-1.5 flex flex-wrap items-center gap-1" data-agent-profile-suggestions>
                  {#each addProfileOptions as name (name)}
                    <button
                      type="button"
                      class="{addForm.profile.trim() === name ? 'iris-control-active' : 'iris-control'} px-2 py-0.5 font-mono text-scaled-[11px]"
                      onclick={() => {
                        addForm.profile = name;
                        clearAddError('profile');
                      }}
                    >
                      {name}
                    </button>
                  {/each}
                </div>
              {/if}
            </WorkspaceField>

            <WorkspaceField
              label="Default project (optional)"
              forId="agent-new-project"
              hint="Where this agent's new sessions start when no project is chosen."
            >
              <select
                id="agent-new-project"
                class="iris-input w-full px-2.5 py-1.5 text-xs"
                bind:value={addProjectChoice}
                onchange={handleAddProjectChoice}
              >
                <option value="">None</option>
                {#each projects as project (project.id)}
                  <option value={project.id}>{project.name}</option>
                {/each}
                <option value={CUSTOM_FOLDER}>Another folder…</option>
              </select>
              {#if addProjectChoice === CUSTOM_FOLDER}
                <div class="mt-1.5">
                  <FolderChooser
                    host={addHost}
                    bind:path={addForm.defaultProject}
                    idPrefix="agent-new-folder"
                    baseline={null}
                    pickerTitle="Choose the agent's default folder"
                    clearable
                    onVerdict={(v) => (addFolderVerdict = v)}
                  />
                </div>
              {/if}
            </WorkspaceField>
          </div>

          {#if addFormError}
            <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{addFormError}</p>
          {/if}
          <div class="flex items-center justify-end gap-2">
            <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={closeAddAgent}>
              Cancel
            </button>
            <button
              type="submit"
              class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
              disabled={addBusy}
            >
              {addBusy ? 'Adding…' : 'Add agent'}
            </button>
          </div>
        </form>
      </SettingGroup>
    {/if}

    {#if hosts.length === 0}
      <SettingGroup label="Agents">
        <p class="px-4 py-3.5 text-xs iris-muted">
          Add a gateway under Gateways before adding agents.
        </p>
      </SettingGroup>
    {:else if agents.length === 0 && !addingAgent}
      <SettingGroup label="Agents">
        <p class="px-4 py-3.5 text-xs iris-muted">
          No agents yet. Add one to see its sessions.
        </p>
      </SettingGroup>
    {:else}
      {#each groups as group (group.host.id)}
        <SettingGroup
          title={group.host.name}
          note={group.host.isLocal ? 'this computer' : undefined}
          data-agents-host={group.host.id}
        >
          {#each group.agents as agent (agent.id)}
            {@const state = ctrl.stateOf(agent.id)}
            {@const summary = summarizeAgentRow({
              agent,
              settings,
              options: state.options,
              loading: state.loading,
              loadError: state.error,
              hostChain: ctrl.hostChainOf(agent.id),
              hostDelegation: ctrl.hostDelegationOf(agent.id),
              hostToolRoutes: ctrl.hostToolRoutesOf(agent.id),
              showComputerUse: ctrl.toolRoutesSupported[agent.id] ?? false,
            })}
            <button
              type="button"
              class="iris-wash-hover iris-focus-ring flex min-h-[48px] w-full items-center gap-3 px-4 py-2 text-left transition-colors"
              data-agent-row={agent.id}
              onclick={() => openAgent(agent.id, 'models')}
            >
              <span
                class="iris-agent-dot h-2.5 w-2.5 shrink-0 rounded-full"
                style={agentColorStyle(agent.color)}
                aria-hidden="true"
              ></span>
              <span class="min-w-0 flex-1">
                <span class="block truncate text-scaled-[13px] font-medium leading-[1.3] iris-ink">
                  {agent.name}
                </span>
                <span class="block truncate text-xs leading-[1.35] iris-muted">
                  {agent.profile?.trim() ? agent.profile : 'Main profile'}
                </span>
              </span>
              <span class="flex shrink-0 items-center gap-2">
                {#if summary.model}
                  <span class="hidden max-w-[14rem] truncate text-xs iris-muted sm:inline-flex">
                    <ModelLabel
                      model={summary.model.model}
                      provider={summary.model.provider}
                      size="dense"
                    />
                  </span>
                {:else if !state.loading}
                  <span class="hidden text-xs iris-dim sm:inline">Gateway default</span>
                {/if}
                {#if summary.problem}
                  <span
                    class="iris-tint-warn rounded-md px-2 py-0.5 text-scaled-[11px] font-medium"
                    data-agent-row-problem
                  >
                    {summary.problem}
                  </span>
                {:else if summary.changeCount > 0}
                  <span
                    class="iris-tint-accent rounded-md px-2 py-0.5 text-scaled-[11px] font-medium"
                    data-agent-row-changes
                  >
                    {summary.changeCount} {summary.changeCount === 1 ? 'change' : 'changes'}
                  </span>
                {/if}
                <SidebarIcon name="chevron" size={12} class="iris-dim" />
              </span>
            </button>
          {/each}
        </SettingGroup>
      {/each}
    {/if}

    <!-- Saved settings of agents that were removed -->
    {#if ctrl.orphans.length > 0}
      <AdvancedBlock label="No longer available ({ctrl.orphans.length})" data-agents-orphans>
        <p class="px-4 py-3 text-xs leading-relaxed iris-muted">
          Settings saved for agents that are not configured any more. They are kept in case the
          agent comes back, and apply again if it does.
        </p>
        <ul class="divide-y divide-[var(--glass-hairline)]">
          {#each ctrl.orphans as entry (entry.hostId + '\u0000' + entry.agentId)}
            <li class="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2.5">
              <div class="min-w-0 flex-1 text-xs">
                <div class="iris-text">
                  <span class="font-mono">{entry.agentId}</span>
                  <span class="iris-dim">on</span>
                  <span>{ctrl.hostName(entry.hostId)}</span>
                </div>
                <div class="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs iris-muted">
                  {#if entry.defaultModel}
                    <span class="flex items-center gap-1">
                      Default:
                      <ModelLabel
                        model={entry.defaultModel.model}
                        provider={entry.defaultModel.provider}
                        size="dense"
                      />
                    </span>
                  {/if}
                  {#if entry.fallbackModels}
                    <span>
                      {entry.fallbackModels.length === 0
                        ? 'No fallback'
                        : `${entry.fallbackModels.length} fallback ${entry.fallbackModels.length === 1 ? 'model' : 'models'}`}
                    </span>
                  {/if}
                  {#if entry.subagentModel}
                    <span>Sub-agent: {subagentSummary(entry.subagentModel)}</span>
                  {/if}
                  {#if entry.computerUse}
                    <span>Computer use: {computerUseSummary(entry.computerUse)}</span>
                  {/if}
                </div>
              </div>
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-xs"
                aria-label="Remove the saved settings of {entry.agentId} on {ctrl.hostName(entry.hostId)}"
                disabled={ctrl.busy}
                onclick={() => ctrl.removeOrphan(entry)}
              >
                Remove
              </button>
            </li>
          {/each}
        </ul>
      </AdvancedBlock>
    {/if}
  </div>
{/if}

{#if ctrl.saveError}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{ctrl.saveError}</p>
{/if}

<script lang="ts">
  import ModelLabel from '../../components/ModelLabel.svelte';
  import ModelPicker from '../../components/ModelPicker.svelte';
  import FolderChooser from '../../components/FolderChooser.svelte';
  import {
    applicableComputerUse,
    applicableSubagentModel,
    DEFAULT_COMPUTER_USE_ROUTE,
    describeChain,
    EMPTY_SUBAGENT_MODEL,
    findAgentOverride,
    gatewayChainFor,
    gatewayComputerUseFor,
    gatewaySubagentModelFor,
    MAX_FALLBACK_MODELS,
    modelAvailability,
    resolveDefaultModel,
    setAgentComputerUse,
    setAgentDefaultModel,
    setAgentFallbackModels,
    setAgentSubagentModel,
  } from '../../agentModels';
  import { modelAccessibleName, modelDisplayName } from '../../modelDisplay';
  import type { FolderVerdict } from '../../projectFolder';
  import { effortText, parseReasoningEffort, type ReasoningEffort } from '../../reasoningEffort';
  import type {
    AgentConfig,
    AgentSettings,
    ComputerUseRouteConfig,
    DelegationRoutingResponse,
    FavoriteModel,
    ModelOptionsResponse,
    ProjectConfig,
    SubagentModelConfig,
  } from '../../types';
  import type { HostView } from '../workspace';
  import AdvancedBlock from '../AdvancedBlock.svelte';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import WorkspaceField from '../WorkspaceField.svelte';
  import type { AgentPageTab } from '../settingsFocus.svelte';
  import {
    AGENT_COLOR_PALETTE,
    agentFormFrom,
    isPaletteColor,
    normalizeHexColor,
    parseCommandError,
    profileChoices,
    projectIdForPath,
    toAgentInput,
    validateAgentForm,
    type AgentForm,
    type FieldErrors,
    type WorkspaceSnapshot,
  } from '../workspace';
  import { listHostProfiles, removeAgent, updateAgent } from '../workspaceIpc';
  import AgentVoiceTab from './AgentVoiceTab.svelte';
  import ComputerUseModelRow from './ComputerUseModelRow.svelte';
  import ComputerUseToolsEditor from './ComputerUseToolsEditor.svelte';
  import FallbackModelsList from './FallbackModelsList.svelte';
  import { chainNames, chainSource, type HostChainView } from './hostChain';
  import {
    delegationSource,
    subagentSummary,
    UNKNOWN_HOST_DELEGATION,
    type HostDelegationView,
  } from './hostDelegation';
  import {
    computerUseSource,
    computerUseSummary,
    UNKNOWN_HOST_TOOL_ROUTES,
    type HostToolRoutesView,
  } from './hostToolRoutes';

  const SUBAGENT_EFFORT_OPTIONS: ReadonlyArray<{ value: ReasoningEffort | ''; label: string }> = [
    { value: '', label: 'Inherit' },
    { value: 'none', label: 'Off' },
    { value: 'minimal', label: 'Minimal' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Medium' },
    { value: 'high', label: 'High' },
    { value: 'xhigh', label: 'XHigh' },
    { value: 'max', label: 'Max' },
  ];

  const CUSTOM_FOLDER = '__custom__';

  function routingBackendLabel(name: string): string {
    if (name === 'iris_models') return 'By @model in chat';
    if (name === 'default') return 'Default';
    if (name === 'model_map') return 'Model map';
    if (name === 'profile_routes') return 'Profile routes';
    return name;
  }

  interface Props {
    agent: AgentConfig;
    hostName: string;
    hosts: readonly Pick<HostView, 'id' | 'name' | 'baseUrl' | 'isLocal'>[];
    agents: readonly AgentConfig[];
    projects: readonly ProjectConfig[];
    settings: AgentSettings;
    options: ModelOptionsResponse | null;
    loading: boolean;
    loadError: string | null;
    favorites: FavoriteModel[];
    tab: AgentPageTab;
    onTabChange: (tab: AgentPageTab) => void;
    onRefresh: () => void;
    onToggleFavorite: (fav: FavoriteModel) => void;
    onSettingsChange: (next: AgentSettings) => void;
    busy: boolean;
    checking: boolean;
    hostChain: HostChainView;
    onFallbackChange: (chain: FavoriteModel[] | null) => Promise<void>;
    onRetry: () => void;
    onAdoptHostChain: () => void;
    checkingSubagent?: boolean;
    hostDelegation?: HostDelegationView;
    onSubagentChange?: (subagent: SubagentModelConfig | null) => Promise<void> | void;
    onRetrySubagent?: () => void;
    onAdoptHostSubagent?: () => void;
    showComputerUse?: boolean;
    checkingComputerUse?: boolean;
    hostToolRoutes?: HostToolRoutesView;
    onComputerUseChange?: (route: ComputerUseRouteConfig | null) => Promise<void> | void;
    onRetryComputerUse?: () => void;
    onAdoptHostComputerUse?: () => void;
    delegationRouting?: DelegationRoutingResponse | null;
    savingDelegation?: boolean;
    delegationError?: string | null;
    onChangeDelegationBackend?: (backend: string) => Promise<void> | void;
    onOpenSection?: (id: string) => void;
    onWorkspaceUpdated: (snapshot: WorkspaceSnapshot) => void;
    onRemoved: (snapshot: WorkspaceSnapshot) => void;
  }

  let {
    agent,
    hostName,
    hosts,
    agents,
    projects,
    settings,
    options,
    loading,
    loadError,
    favorites,
    tab,
    onTabChange,
    onRefresh,
    onToggleFavorite,
    onSettingsChange,
    busy,
    checking,
    hostChain,
    onFallbackChange,
    onRetry,
    onAdoptHostChain,
    checkingSubagent = false,
    hostDelegation = UNKNOWN_HOST_DELEGATION,
    onSubagentChange = () => {},
    onRetrySubagent = () => {},
    onAdoptHostSubagent = () => {},
    showComputerUse = false,
    checkingComputerUse = false,
    hostToolRoutes = UNKNOWN_HOST_TOOL_ROUTES,
    onComputerUseChange = () => {},
    onRetryComputerUse = () => {},
    onAdoptHostComputerUse = () => {},
    delegationRouting = null,
    savingDelegation = false,
    delegationError = null,
    onChangeDelegationBackend = () => {},
    onOpenSection,
    onWorkspaceUpdated,
    onRemoved,
  }: Props = $props();

  const tabChoices: ReadonlyArray<{ value: AgentPageTab; label: string }> = [
    { value: 'models', label: 'Models' },
    { value: 'voice', label: 'Voice' },
    { value: 'details', label: 'Details' },
  ];

  // --- Models tab derivations ---
  const override = $derived(findAgentOverride(settings, agent));
  const resolved = $derived(resolveDefaultModel(settings, agent, options));
  const inherited = $derived(
    resolveDefaultModel(setAgentDefaultModel(settings, agent, null), agent, options),
  );
  const ownDefault = $derived(override?.defaultModel ?? null);
  const ownDefaultMissing = $derived(
    resolved.candidates.some((c) => c.source === 'agent' && c.availability === 'missing'),
  );
  const globalDefaultMissing = $derived(
    !ownDefault && inherited.candidates.some((c) => c.availability === 'missing'),
  );

  const inheritedShown = $derived.by(() => {
    if (inherited.model) return { model: inherited.model, label: 'Following Models' };
    if (!inherited.verified && settings.global.defaultModel) {
      return { model: settings.global.defaultModel, label: 'Following Models' };
    }
    if (inherited.hostDefault) return { model: inherited.hostDefault, label: 'Gateway default' };
    return { model: null, label: 'Gateway default' };
  });

  const source = $derived(chainSource(settings, agent, options, hostChain));
  const chain = $derived(hostChain.chain);
  const startModel = $derived(resolved.model ?? resolved.hostDefault);
  const entries = $derived(describeChain(chain, startModel, options));
  const tooLong = $derived(chain.length > MAX_FALLBACK_MODELS);
  const editable = $derived(hostChain.writable && options && !loading && !tooLong);
  const globalTarget = $derived(
    gatewayChainFor(setAgentFallbackModels(settings, agent, null), agent, options, chain) ?? [],
  );
  const retryTarget = $derived(gatewayChainFor(settings, agent, options, chain) ?? []);
  let editingHost = $state(false);

  async function changeFallback(next: FavoriteModel[] | null) {
    await onFallbackChange(next);
    if (source !== 'host') editingHost = false;
  }

  const sourceNote = $derived(`Models offered by ${agent.name} on ${hostName}`);
  const idPrefix = $derived(`agent-models-${agent.hostId}-${agent.id}`);

  function nameOf(model: FavoriteModel): string {
    return modelDisplayName(model.model, { provider: model.provider });
  }

  const startsOn = $derived(
    resolved.model ? nameOf(resolved.model) : "the gateway's own default",
  );

  // --- Sub-agents ---
  const subSource = $derived(delegationSource(settings, agent, options, hostDelegation));
  const ownSubagent = $derived(override?.subagentModel ?? null);
  const globalSubagent = $derived(settings.global.subagentModel ?? EMPTY_SUBAGENT_MODEL);
  const savedSubagent = $derived(applicableSubagentModel(settings, agent));
  const displayedSubagent = $derived(
    hostDelegation.status === 'ready' ? hostDelegation.defaults : savedSubagent,
  );
  const subagentEditable = $derived(
    hostDelegation.status === 'ready' &&
      hostDelegation.writable &&
      !hostDelegation.customEndpoint &&
      !hostDelegation.pushing,
  );
  const ownSubagentMissing = $derived(
    ownSubagent?.model != null && modelAvailability(options, ownSubagent.model) === 'missing',
  );
  const globalSubagentMissing = $derived(
    ownSubagent === null &&
      globalSubagent.model !== null &&
      modelAvailability(options, globalSubagent.model) === 'missing',
  );
  const hostSubagentMissing = $derived(
    !ownSubagentMissing &&
      !globalSubagentMissing &&
      hostDelegation.status === 'ready' &&
      hostDelegation.defaults.model !== null &&
      modelAvailability(options, hostDelegation.defaults.model) === 'missing',
  );
  const globalSubagentTarget = $derived(
    gatewaySubagentModelFor(
      setAgentSubagentModel(settings, agent, null),
      agent,
      options,
      hostDelegation.defaults,
    ) ?? EMPTY_SUBAGENT_MODEL,
  );
  const retrySubagentTarget = $derived(
    gatewaySubagentModelFor(settings, agent, options, hostDelegation.defaults) ?? EMPTY_SUBAGENT_MODEL,
  );
  const namedRoutesOverrideDefault = $derived(
    Boolean(
      delegationRouting?.supported &&
        (delegationRouting.configured === 'model_map' ||
          delegationRouting.configured === 'profile_routes'),
    ),
  );

  // --- Computer use ---
  const cuSource = $derived(computerUseSource(settings, agent, options, hostToolRoutes));
  const ownComputerUse = $derived(override?.computerUse ?? null);
  const globalComputerUse = $derived(settings.global.computerUse ?? DEFAULT_COMPUTER_USE_ROUTE);
  const savedComputerUse = $derived(applicableComputerUse(settings, agent));
  const displayedComputerUse = $derived(
    hostToolRoutes.status === 'ready'
      ? (hostToolRoutes.route ?? DEFAULT_COMPUTER_USE_ROUTE)
      : savedComputerUse,
  );
  const cuEnabled = $derived(Boolean(displayedComputerUse.enabled && displayedComputerUse.model));
  const cuEditable = $derived(
    hostToolRoutes.status === 'ready' && hostToolRoutes.writable && !hostToolRoutes.pushing,
  );
  const cuScopeSummary = $derived.by(() => {
    const parts: string[] = [];
    if (displayedComputerUse.includeBuiltinTools) parts.push('Built-in tools');
    if (displayedComputerUse.mcpServers.length > 0) {
      parts.push(
        displayedComputerUse.mcpServers.length === 1
          ? '1 MCP server'
          : `${displayedComputerUse.mcpServers.length} MCP servers`,
      );
    }
    if (displayedComputerUse.extraTools.length > 0) {
      parts.push(
        displayedComputerUse.extraTools.length === 1
          ? '1 extra tool'
          : `${displayedComputerUse.extraTools.length} extra tools`,
      );
    }
    if (displayedComputerUse.exitTools.length > 0) {
      parts.push(
        displayedComputerUse.exitTools.length === 1
          ? '1 exit tool'
          : `${displayedComputerUse.exitTools.length} exit tools`,
      );
    }
    return parts.length > 0 ? parts.join(' · ') : 'No tools selected';
  });
  const cuWarning = $derived.by(() => {
    if (
      ownComputerUse?.enabled &&
      ownComputerUse.model &&
      modelAvailability(options, ownComputerUse.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not offer ${nameOf(ownComputerUse.model)}. The saved choice is kept while computer-use routing stays off here.`,
      };
    }
    if (
      ownComputerUse === null &&
      globalComputerUse.enabled &&
      globalComputerUse.model &&
      modelAvailability(options, globalComputerUse.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not offer the global computer-use model, ${nameOf(globalComputerUse.model)}, so computer-use routing stays off here.`,
      };
    }
    if (
      hostToolRoutes.status === 'ready' &&
      hostToolRoutes.route?.enabled &&
      hostToolRoutes.route.model &&
      modelAvailability(options, hostToolRoutes.route.model) === 'missing'
    ) {
      return {
        badge: 'Not offered',
        message: `${hostName} does not list ${nameOf(hostToolRoutes.route.model)} in its model catalog.`,
      };
    }
    return null;
  });
  const globalComputerUseTarget = $derived(
    gatewayComputerUseFor(
      setAgentComputerUse(settings, agent, null),
      agent,
      options,
      hostToolRoutes.route,
    ) ?? null,
  );
  const retryComputerUseTarget = $derived(
    gatewayComputerUseFor(settings, agent, options, hostToolRoutes.route) ?? null,
  );

  const hasAdvanced = $derived(
    Boolean(delegationRouting?.supported) || (showComputerUse && cuEnabled && cuEditable),
  );

  // --- Details tab state ---
  let form = $state<AgentForm>({ name: '', color: '', hostId: '', profile: '', defaultProject: '' });
  let customColor = $state(false);
  let projectChoice = $state('');
  let folderBaseline = $state<string | null>(null);
  let folderVerdict = $state<FolderVerdict | null>(null);
  let suggestedProfiles = $state<Record<string, string[]>>({});
  let errors = $state<FieldErrors>({});
  let formError = $state<string | null>(null);
  let savedMessage = $state<string | null>(null);
  let savingDetails = $state(false);
  let confirmingRemove = $state(false);
  let removing = $state(false);

  const agentHost = $derived(hosts.find((h) => h.id === form.hostId) ?? null);
  const profileOptions = $derived(
    profileChoices(suggestedProfiles[form.hostId] ?? [], [...agents], form.hostId),
  );
  const hostKnowsProfiles = $derived((suggestedProfiles[form.hostId] ?? []).length > 0);

  function resetFormFromAgent(target: AgentConfig) {
    const initial = agentFormFrom(target);
    form = initial;
    customColor = !isPaletteColor(initial.color);
    folderBaseline = initial.defaultProject.trim() || null;
    folderVerdict = null;
    projectChoice = initial.defaultProject.trim()
      ? (projectIdForPath(initial.defaultProject, [...projects]) ?? CUSTOM_FOLDER)
      : '';
    errors = {};
    formError = null;
    savedMessage = null;
    confirmingRemove = false;
    void loadProfiles(initial.hostId);
  }

  let loadedAgentKey = '';
  $effect(() => {
    const key = `${agent.id}\u0000${agent.name}\u0000${agent.color}\u0000${agent.hostId}\u0000${agent.profile ?? ''}\u0000${agent.defaultProject ?? ''}`;
    if (key !== loadedAgentKey) {
      loadedAgentKey = key;
      resetFormFromAgent(agent);
    }
  });

  async function loadProfiles(hostId: string) {
    if (!hostId || hostId in suggestedProfiles) return;
    try {
      const found = await listHostProfiles(hostId);
      suggestedProfiles = { ...suggestedProfiles, [hostId]: found.profiles };
    } catch {
      suggestedProfiles = { ...suggestedProfiles, [hostId]: [] };
    }
  }

  function clearError(field: string) {
    savedMessage = null;
    if (field in errors) {
      const { [field]: _dropped, ...rest } = errors;
      errors = rest;
    }
  }

  function handleProjectChoice() {
    savedMessage = null;
    if (projectChoice === CUSTOM_FOLDER) return;
    form.defaultProject = projects.find((p) => p.id === projectChoice)?.path ?? '';
  }

  async function saveDetails() {
    if (savingDetails) return;
    errors = validateAgentForm(form, [...agents], [...hosts], agent.id);
    formError = null;
    savedMessage = null;
    if (Object.keys(errors).length > 0) return;
    if (
      projectChoice === CUSTOM_FOLDER &&
      form.defaultProject.trim() &&
      !folderVerdict?.canUse
    ) {
      formError =
        folderVerdict?.state === 'checking'
          ? 'The default folder is still being checked. Try again in a moment.'
          : 'Choose a default folder that exists, or set the default project to None.';
      return;
    }
    savingDetails = true;
    try {
      const snapshot = await updateAgent(agent.id, toAgentInput(form));
      onWorkspaceUpdated(snapshot);
      savedMessage = 'Saved.';
    } catch (err) {
      const failure = parseCommandError(err);
      errors = failure.fields;
      formError = Object.keys(failure.fields).length > 0 ? null : failure.message;
    } finally {
      savingDetails = false;
    }
  }

  async function handleRemoveAgent() {
    if (removing) return;
    removing = true;
    formError = null;
    try {
      const snapshot = await removeAgent(agent.id);
      onRemoved(snapshot);
    } catch (err) {
      formError = parseCommandError(err).message;
    } finally {
      removing = false;
    }
  }
</script>

<div class="space-y-6" data-agent-page="{agent.hostId}/{agent.id}">
  <div>
    <ChoiceGroup
      label="{agent.name} sections"
      value={tab}
      choices={tabChoices}
      onChange={(next) => onTabChange(next)}
    />
  </div>

  {#if tab === 'models'}
    <SettingGroup
      title="Models"
      note="Anything you leave alone follows Settings, Models."
      inert={busy}
      data-agent-card="{agent.hostId}/{agent.id}"
    >
      {#if loading || loadError}
        <div class="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-xs">
          {#if loading}
            <span class="iris-dim" role="status">Loading models…</span>
          {:else if loadError}
            <span class="iris-dim" role="status" title={loadError} data-agent-unavailable>
              Model list unavailable
            </span>
            <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={onRefresh}>
              Try again
            </button>
          {/if}
        </div>
      {/if}

      <!-- Default model -->
      <div
        class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5 px-4 py-3.5"
        data-setting-row
        data-agent-default
      >
        <div class="min-w-[12rem] flex-1">
          <label for="{idPrefix}-default" class="text-scaled-[13px] font-medium iris-ink">Default model</label>
          <p class="mt-0.5 text-xs leading-relaxed iris-muted">
            {#if ownDefault}
              Changed for {agent.name} ·
              <button
                type="button"
                class="iris-accent-ink hover:underline"
                aria-label="Reset default model for {agent.name} to follow Models"
                data-agent-clear-default
                onclick={() => onSettingsChange(setAgentDefaultModel(settings, agent, null))}
              >
                Reset
              </button>
            {:else}
              Following Models
            {/if}
          </p>
        </div>
        <div class="flex min-w-0 max-w-full items-center gap-1.5">
          <ModelPicker
            triggerId="{idPrefix}-default"
            title="Default model for {agent.name}"
            {sourceNote}
            defaultOption={{
              label: inheritedShown.label,
              hint: 'Use what Settings, Models sets; without one, the gateway decides.',
              model: inheritedShown.model?.model ?? null,
              provider: inheritedShown.model?.provider ?? null,
              triggerOrder: 'model-first',
            }}
            currentModel={ownDefault?.model ?? null}
            currentProvider={ownDefault?.provider ?? null}
            {options}
            {loading}
            {loadError}
            {favorites}
            triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
            triggerAriaLabel={ownDefault
              ? `Default model for ${agent.name}: ${modelAccessibleName(ownDefault.model, { provider: ownDefault.provider })}. Change model`
              : `Default model for ${agent.name}: ${inheritedShown.model ? `${modelAccessibleName(inheritedShown.model.model, { provider: inheritedShown.model.provider })}, ` : ''}${inheritedShown.label.toLowerCase()}. Change model`}
            {onRefresh}
            {onToggleFavorite}
            onSelect={(selection) =>
              onSettingsChange(
                setAgentDefaultModel(
                  settings,
                  agent,
                  selection ? { provider: selection.provider, model: selection.model } : null,
                ),
              )}
          />
        </div>
        {#if ownDefaultMissing && ownDefault}
          <p class="w-full text-xs" data-agent-warning="default">
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName} no longer offers {nameOf(ownDefault)}. The choice is kept and skipped: new
              sessions start on {startsOn}.
            </span>
          </p>
        {:else if globalDefaultMissing && settings.global.defaultModel}
          <p class="w-full text-xs" data-agent-warning="default">
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName} does not offer the global default, {nameOf(settings.global.defaultModel)}, so
              this agent starts on its gateway's own default.
            </span>
          </p>
        {/if}
      </div>

      <!-- Fallback models -->
      <div
        class="px-4 py-3.5"
        data-setting-row
        data-agent-fallback={source === 'agent' ? 'own' : source === 'global' ? 'inherited' : source ?? 'unknown'}
        data-agent-host-chain={hostChain.status}
      >
        <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2">
          <div class="min-w-[12rem] flex-1">
            <div class="text-scaled-[13px] font-medium iris-ink">Fallback models</div>
            <p class="mt-0.5 text-xs leading-relaxed iris-muted">
              {#if checking}
                <span role="status">Checking fallbacks on {hostName}…</span>
              {:else if hostChain.pushing}
                <span role="status">Updating {hostName}… Last confirmed list below.</span>
              {:else if hostChain.status === 'loading'}
                <span role="status">Checking fallbacks on {hostName}…</span>
              {:else if hostChain.status === 'absent'}
                {hostName} keeps its own fallback configuration. Install the Iris gateway bridge to see it here.
              {:else if hostChain.status === 'unavailable'}
                <span role="status">Could not verify fallbacks on {hostName}.</span>
              {:else if hostChain.pushError}
                Current list on {hostName}. The update is unconfirmed.
              {:else if source === 'host'}
                <span data-agent-host-differs>Set on the gateway.</span>
              {:else if source === 'global'}
                Following Models
              {:else}
                Changed for {agent.name}
                {#if editable && !hostChain.pushing && (!hostChain.pushError || override?.fallbackModels)}
                  ·
                  <button
                    type="button"
                    class="iris-accent-ink hover:underline"
                    title={globalTarget.length ? chainNames(globalTarget) : 'No global fallback models available here.'}
                    aria-label="Reset fallback models for {agent.name} to follow Models"
                    data-agent-clear-fallback
                    onclick={() => changeFallback(null)}
                  >
                    Reset
                  </button>
                {/if}
              {/if}
            </p>
          </div>
          <div class="flex flex-wrap items-center gap-1.5">
            {#if hostChain.status === 'unavailable' && !loadError}
              <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={onRefresh}>
                Try again
              </button>
            {:else if editable && !hostChain.pushing}
              {#if source === 'global'}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs"
                  aria-label="Change fallback models for {agent.name}"
                  data-agent-own-fallback
                  onclick={onAdoptHostChain}
                >
                  Change for {agent.name}
                </button>
                {#if chain.length}
                  <button
                    type="button"
                    class="iris-control px-2.5 py-1 text-xs"
                    aria-label="Clear fallbacks for {agent.name}"
                    data-agent-no-fallback
                    onclick={() => changeFallback([])}
                  >
                    Clear fallbacks
                  </button>
                {/if}
              {:else if source === 'host'}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs"
                  onclick={() => (editingHost = !editingHost)}
                >
                  {editingHost ? 'Cancel edit' : 'Edit this list'}
                </button>
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs"
                  title="Save this as {agent.name}'s list in Iris without changing {hostName}"
                  data-agent-adopt-chain
                  onclick={onAdoptHostChain}
                >
                  Keep it
                </button>
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs"
                  title={globalTarget.length ? chainNames(globalTarget) : 'No global fallback models available here.'}
                  data-agent-clear-fallback
                  onclick={() => changeFallback(null)}
                >
                  Use Iris's
                </button>
              {/if}
            {/if}
          </div>
        </div>

        {#if hostChain.status === 'ready'}
          <div class="mt-2">
            {#if editable && !hostChain.pushing && (source === 'agent' || (source === 'host' && editingHost))}
              <FallbackModelsList
                {chain}
                {entries}
                {startModel}
                {options}
                {loading}
                {loadError}
                {favorites}
                {idPrefix}
                subject={agent.name}
                {sourceNote}
                {hostName}
                {onRefresh}
                {onToggleFavorite}
                onChange={changeFallback}
              />
            {:else if !chain.length}
              <p class="text-xs iris-dim">No fallback</p>
            {:else}
              <ol
                class="space-y-1"
                data-agent-inherited-chain={source === 'global' ? '' : undefined}
                aria-label="Fallback models for {agent.name}"
              >
                {#each entries as entry, i (entry.model.provider + '\u0000' + entry.model.model)}
                  <li class="flex flex-wrap items-center gap-1.5 text-xs iris-muted" data-fallback-state={entry.state}>
                    <span class="w-4 shrink-0 text-right font-mono text-scaled-[11px] iris-dim">{i + 1}</span>
                    <ModelLabel model={entry.model.model} provider={entry.model.provider} />
                    {#if entry.state === 'missing'}
                      <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium" data-agent-warning="fallback">
                        Not listed by {hostName}
                      </span>
                    {:else if entry.state === 'duplicate'}
                      <span class="iris-pill px-1.5 py-0.5 text-scaled-[11px] iris-dim">same as default · skipped</span>
                    {/if}
                  </li>
                {/each}
              </ol>
            {/if}
          </div>
          {#if !hostChain.pushing && (!hostChain.writable || tooLong || (source === 'global' && chain.length < settings.global.fallbackModels.length) || (source === 'host' && editingHost))}
            <p class="mt-2 text-xs leading-relaxed iris-dim" data-agent-host-in-sync={source !== 'host' ? '' : undefined}>
              {#if !hostChain.writable}
                Read-only. This gateway cannot save changes from Iris.
              {:else if tooLong}
                Edit this list on the gateway. Iris can save up to {MAX_FALLBACK_MODELS} models.
              {:else if source === 'global' && chain.length < settings.global.fallbackModels.length}
                Only models offered here are included.
              {:else if source === 'host' && editingHost}
                Changes save immediately for this agent.
              {/if}
            </p>
          {/if}
        {/if}
        {#if hostChain.pushError && !hostChain.pushing}
          <div class="mt-2 text-xs iris-muted" role="status" data-agent-host-chain-error>
            Saved in Iris. Could not update {hostName}. {hostChain.pushError}
            {#if editable}
              <button type="button" class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-xs" onclick={onRetry}>
                {retryTarget.length ? `Retry with ${chainNames(retryTarget)}` : 'Retry clearing fallbacks'}
              </button>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Sub-agents -->
      <div
        class="px-4 py-3.5"
        data-setting-row
        data-agent-subagent={subSource === 'agent' ? 'own' : subSource === 'global' ? 'inherited' : subSource ?? 'unknown'}
        data-agent-host-delegation={hostDelegation.status}
      >
        <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5">
          <div class="min-w-[12rem] flex-1">
            <label for="{idPrefix}-subagent" class="text-scaled-[13px] font-medium iris-ink">
              Sub-agent model
            </label>
            <p class="mt-0.5 text-xs leading-relaxed iris-muted">
              {#if checkingSubagent || hostDelegation.status === 'loading'}
                <span role="status">Checking sub-agent settings on {hostName}…</span>
              {:else if hostDelegation.pushing}
                <span role="status">Updating {hostName}…</span>
              {:else if hostDelegation.status === 'absent'}
                {hostName} keeps its own sub-agent settings. Update or install the Iris gateway bridge to sync them here.
              {:else if hostDelegation.status === 'unavailable'}
                <span role="status">Could not verify sub-agent settings on {hostName}.</span>
              {:else if hostDelegation.pushError}
                Current setting on {hostName}. The update is unconfirmed.
              {:else if subSource === 'host'}
                <span data-agent-subagent-host-differs>Set on the gateway.</span>
              {:else if subSource === 'global'}
                Following Models
              {:else}
                Changed for {agent.name}
                {#if subagentEditable}
                  ·
                  <button
                    type="button"
                    class="iris-accent-ink hover:underline"
                    title={subagentSummary(globalSubagentTarget)}
                    aria-label="Reset sub-agent model for {agent.name} to follow Models"
                    data-agent-clear-subagent
                    onclick={() => void onSubagentChange(null)}
                  >
                    Reset
                  </button>
                {/if}
              {/if}
            </p>
          </div>
          <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
            {#if hostDelegation.status === 'unavailable' && !loadError}
              <button type="button" class="iris-control px-2.5 py-1 text-xs" onclick={onRefresh}>
                Try again
              </button>
            {:else if subagentEditable}
              <ModelPicker
                triggerId="{idPrefix}-subagent"
                title="Sub-agent default model for {agent.name}"
                {sourceNote}
                defaultOption={{
                  label: 'Same as agent',
                  hint: "Sub-agents use this agent's model.",
                }}
                currentModel={displayedSubagent.model?.model ?? null}
                currentProvider={displayedSubagent.model?.provider ?? null}
                showReasoning={true}
                allowInheritEffort={true}
                reasoningEffort={displayedSubagent.reasoningEffort}
                {options}
                {loading}
                {loadError}
                {favorites}
                triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
                triggerAriaLabel={displayedSubagent.model
                  ? `Sub-agent model for ${agent.name}: ${modelAccessibleName(displayedSubagent.model.model, { provider: displayedSubagent.model.provider })}. Change model`
                  : `Sub-agent model for ${agent.name}: same as agent. Change model`}
                {onRefresh}
                {onToggleFavorite}
                onSelect={(selection) =>
                  onSubagentChange(
                    selection
                      ? {
                          model: { provider: selection.provider, model: selection.model },
                          reasoningEffort: parseReasoningEffort(selection.reasoningEffort) ?? null,
                        }
                      : {
                          model: null,
                          reasoningEffort: displayedSubagent.reasoningEffort,
                        },
                  )}
              />
              {#if displayedSubagent.model === null}
                <label class="flex items-center gap-1.5 text-xs iris-muted">
                  <span>Effort</span>
                  <select
                    class="iris-control rounded-lg px-2 py-1 text-xs"
                    aria-label="Sub-agent reasoning effort for {agent.name}"
                    data-agent-subagent-effort
                    value={displayedSubagent.reasoningEffort ?? ''}
                    disabled={busy}
                    onchange={(e) =>
                      void onSubagentChange({
                        model: null,
                        reasoningEffort:
                          parseReasoningEffort((e.currentTarget as HTMLSelectElement).value) ?? null,
                      })}
                  >
                    {#each SUBAGENT_EFFORT_OPTIONS as opt (opt.value)}
                      <option value={opt.value}>{opt.label}</option>
                    {/each}
                  </select>
                </label>
              {/if}
              {#if subSource === 'host'}
                <button
                  type="button"
                  class="iris-control shrink-0 px-2.5 py-1 text-xs"
                  title="Save this as {agent.name}'s sub-agent setting in Iris without changing {hostName}"
                  data-agent-adopt-subagent
                  onclick={onAdoptHostSubagent}
                >
                  Keep it
                </button>
                <button
                  type="button"
                  class="iris-control shrink-0 px-2.5 py-1 text-xs"
                  title={subagentSummary(globalSubagentTarget)}
                  aria-label="Use Iris's sub-agent setting for {agent.name}"
                  data-agent-clear-subagent
                  onclick={() => void onSubagentChange(null)}
                >
                  Use Iris's
                </button>
              {/if}
            {:else if hostDelegation.status === 'ready' && hostDelegation.customEndpoint}
              <span class="text-xs iris-muted" data-agent-subagent-custom-endpoint>
                Custom endpoint{hostDelegation.defaults.reasoningEffort
                  ? ` · ${effortText(hostDelegation.defaults.reasoningEffort).name}`
                  : ''}
              </span>
            {:else if hostDelegation.status === 'ready'}
              <span class="text-xs iris-muted" data-agent-subagent-readonly>
                {subagentSummary(hostDelegation.defaults)}
              </span>
            {/if}
          </div>
        </div>

        {#if ownSubagentMissing && ownSubagent?.model}
          <p class="mt-1.5 text-xs" data-agent-warning="subagent">
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName} does not offer {modelDisplayName(ownSubagent.model.model, { provider: ownSubagent.model.provider })}.
              The saved choice is kept while sub-agents fall back to this agent's model.
            </span>
          </p>
        {:else if globalSubagentMissing && globalSubagent.model}
          <p class="mt-1.5 text-xs" data-agent-warning="subagent">
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName} does not offer the global sub-agent model,
              {modelDisplayName(globalSubagent.model.model, { provider: globalSubagent.model.provider })},
              so sub-agents use this agent's model.
            </span>
          </p>
        {:else if hostSubagentMissing && hostDelegation.defaults.model}
          <p class="mt-1.5 text-xs" data-agent-warning="subagent">
            <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">Not offered</span>
            <span class="iris-muted">
              {hostName} does not list
              {modelDisplayName(hostDelegation.defaults.model.model, { provider: hostDelegation.defaults.model.provider })}
              in its model catalog.
            </span>
          </p>
        {/if}

        {#if namedRoutesOverrideDefault && delegationRouting}
          <p class="mt-1.5 text-xs leading-relaxed iris-dim" data-agent-subagent-route-hint>
            Named routes (<code class="iris-ink">{delegationRouting.configured}</code>) override the
            default sub-agent model when matched.
          </p>
        {/if}

        {#if hostDelegation.status === 'ready' && !hostDelegation.pushing && (!hostDelegation.writable || hostDelegation.customEndpoint)}
          <p class="mt-1.5 text-xs leading-relaxed iris-dim" data-agent-host-delegation-in-sync={subSource !== 'host' ? '' : undefined}>
            {#if !hostDelegation.writable}
              Read-only. This gateway cannot save changes from Iris.
            {:else if hostDelegation.customEndpoint}
              Edit this custom endpoint on the gateway.
            {/if}
          </p>
        {/if}

        {#if hostDelegation.pushError && !hostDelegation.pushing}
          <div class="mt-1.5 text-xs iris-muted" role="status" data-agent-host-subagent-error>
            Saved in Iris. Could not update {hostName}. {hostDelegation.pushError}
            {#if subagentEditable}
              <button
                type="button"
                class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-xs"
                onclick={onRetrySubagent}
              >
                Retry with {subagentSummary(retrySubagentTarget)}
              </button>
            {/if}
          </div>
        {/if}
      </div>

      <!-- Computer use model -->
      {#if showComputerUse}
        <ComputerUseModelRow
          mode="agent"
          {idPrefix}
          subject={agent.name}
          {hostName}
          {sourceNote}
          {options}
          {loading}
          {loadError}
          {favorites}
          {busy}
          value={displayedComputerUse}
          source={cuSource}
          hasOwnOverride={ownComputerUse !== null}
          {hostToolRoutes}
          checking={checkingComputerUse}
          globalSummary={computerUseSummary(globalComputerUseTarget)}
          retrySummary={computerUseSummary(retryComputerUseTarget)}
          warning={cuWarning}
          hideScope={true}
          agentPageWording={true}
          {onRefresh}
          {onToggleFavorite}
          onChange={(next) => onComputerUseChange(next)}
          onClearOverride={() => onComputerUseChange(null)}
          onAdoptHost={onAdoptHostComputerUse}
          onRetry={onRetryComputerUse}
        />
      {/if}
    </SettingGroup>

    {#if hasAdvanced}
      <AdvancedBlock label="Advanced" data-agent-advanced>
        {#if delegationRouting?.supported}
          <SettingRow
            label="How sub-agents pick a model"
            description="Lets you name a model for each one in chat."
            controlId="{idPrefix}-delegation-routing"
          >
            <select
              id="{idPrefix}-delegation-routing"
              class="iris-control rounded-lg px-2.5 py-1.5 text-xs"
              aria-label="How sub-agents pick a model for {agent.name}"
              data-agent-delegation-routing={agent.id}
              value={delegationRouting.configured}
              disabled={busy || savingDelegation}
              onchange={(e) =>
                void onChangeDelegationBackend((e.currentTarget as HTMLSelectElement).value)}
            >
              {#each delegationRouting.backends as backend (backend.name)}
                <option value={backend.name} disabled={backend.available === false}>
                  {routingBackendLabel(backend.name)}{backend.available === false ? ' (unavailable)' : ''}
                </option>
              {/each}
            </select>
            {#snippet below()}
              {#if delegationRouting?.blockedReason}
                <p class="iris-tint-warn rounded px-2 py-1 text-xs" role="status">
                  {delegationRouting.blockedReason}
                </p>
              {/if}
              {#if delegationError}
                <p class="iris-tint-err rounded px-2 py-1 text-xs" role="alert">
                  {delegationError}
                </p>
              {/if}
            {/snippet}
          </SettingRow>
        {/if}

        {#if showComputerUse && cuEnabled && cuEditable}
          <div class="px-4 py-3.5" data-setting-row data-computer-use-scope>
            <div class="flex flex-wrap items-baseline justify-between gap-2">
              <div class="text-scaled-[13px] font-medium iris-ink">Computer use tools</div>
              <span class="text-xs iris-muted" data-computer-use-scope-summary>{cuScopeSummary}</span>
            </div>
            <div class="mt-3">
              <ComputerUseToolsEditor
                subject={agent.name}
                value={displayedComputerUse}
                availableScopes={hostToolRoutes.availableScopes}
                {busy}
                onChange={(patch) => void onComputerUseChange({ ...displayedComputerUse, ...patch })}
              />
            </div>
          </div>
        {/if}
      </AdvancedBlock>
    {/if}
  {:else if tab === 'voice'}
    <AgentVoiceTab {agent} {onOpenSection} />
  {:else}
    <!-- Details tab -->
    <SettingGroup title="Details">
      <form
        class="space-y-3.5 px-4 py-4"
        onsubmit={(e) => {
          e.preventDefault();
          void saveDetails();
        }}
      >
        <div class="grid gap-3 sm:grid-cols-2">
          <WorkspaceField label="Name" forId="agent-detail-name" error={errors.name}>
            <input
              id="agent-detail-name"
              type="text"
              class="iris-input w-full px-2.5 py-1.5 text-xs"
              placeholder="Research"
              aria-invalid={errors.name ? 'true' : undefined}
              bind:value={form.name}
              oninput={() => clearError('name')}
            />
          </WorkspaceField>
          <WorkspaceField label="Gateway" forId="agent-detail-host" error={errors.hostId}>
            <select
              id="agent-detail-host"
              class="iris-input w-full px-2.5 py-1.5 text-xs"
              aria-invalid={errors.hostId ? 'true' : undefined}
              bind:value={form.hostId}
              onchange={() => {
                clearError('hostId');
                clearError('profile');
                void loadProfiles(form.hostId);
              }}
            >
              {#each hosts as host (host.id)}
                <option value={host.id}>{host.name}</option>
              {/each}
            </select>
          </WorkspaceField>
        </div>

        <WorkspaceField label="Color" forId="agent-detail-color-custom" error={errors.color}>
          <div class="flex flex-wrap items-center gap-1.5" role="radiogroup" aria-label="Agent color">
            {#each AGENT_COLOR_PALETTE as swatch (swatch.value)}
              {@const selected = !customColor && normalizeHexColor(form.color) === swatch.value}
              <button
                type="button"
                role="radio"
                aria-checked={selected}
                aria-label={swatch.label}
                title={swatch.label}
                class="h-6 w-6 rounded-full p-0.5 {selected ? 'iris-control-active' : 'iris-control'}"
                onclick={() => {
                  customColor = false;
                  form.color = swatch.value;
                  clearError('color');
                }}
              >
                <span class="block h-full w-full rounded-full" style="background-color: {swatch.value};"></span>
              </button>
            {/each}
            <button
              type="button"
              role="radio"
              aria-checked={customColor}
              class="{customColor ? 'iris-control-active' : 'iris-control'} px-2.5 py-1 text-xs"
              onclick={() => (customColor = true)}
            >
              Custom
            </button>
            {#if customColor}
              <input
                type="color"
                class="h-6 w-8 cursor-pointer rounded border-0 bg-transparent p-0"
                aria-label="Pick a custom color"
                value={normalizeHexColor(form.color) ?? '#6366f1'}
                oninput={(e) => {
                  form.color = e.currentTarget.value;
                  clearError('color');
                }}
              />
              <input
                id="agent-detail-color-custom"
                type="text"
                spellcheck="false"
                class="iris-input w-24 px-2 py-1 font-mono text-xs"
                placeholder="#6366f1"
                aria-invalid={errors.color ? 'true' : undefined}
                bind:value={form.color}
                oninput={() => clearError('color')}
              />
            {/if}
          </div>
        </WorkspaceField>

        <div class="grid gap-3 sm:grid-cols-2">
          <WorkspaceField
            label="Hermes profile (optional)"
            forId="agent-detail-profile"
            error={errors.profile}
            hint={hostKnowsProfiles
              ? 'Leave empty for the main profile, pick one found on this gateway, or type a name.'
              : 'Leave empty for the main profile, or type the profile name as it is on the gateway.'}
          >
            <input
              id="agent-detail-profile"
              type="text"
              spellcheck="false"
              autocapitalize="off"
              list="agent-detail-profile-list"
              class="iris-input w-full px-2.5 py-1.5 font-mono text-xs"
              placeholder="Main profile"
              aria-invalid={errors.profile ? 'true' : undefined}
              bind:value={form.profile}
              oninput={() => clearError('profile')}
            />
            <datalist id="agent-detail-profile-list">
              {#each profileOptions as name (name)}
                <option value={name}></option>
              {/each}
            </datalist>
          </WorkspaceField>

          <WorkspaceField
            label="Default project (optional)"
            forId="agent-detail-project"
            hint="Where this agent's new sessions start when no project is chosen."
          >
            <select
              id="agent-detail-project"
              class="iris-input w-full px-2.5 py-1.5 text-xs"
              bind:value={projectChoice}
              onchange={handleProjectChoice}
            >
              <option value="">None</option>
              {#each projects as project (project.id)}
                <option value={project.id}>{project.name}</option>
              {/each}
              <option value={CUSTOM_FOLDER}>Another folder…</option>
            </select>
            {#if projectChoice === CUSTOM_FOLDER}
              <div class="mt-1.5">
                <FolderChooser
                  host={agentHost}
                  bind:path={form.defaultProject}
                  idPrefix="agent-detail-folder"
                  baseline={folderBaseline}
                  pickerTitle="Choose the agent's default folder"
                  clearable
                  onVerdict={(v) => (folderVerdict = v)}
                />
              </div>
            {/if}
          </WorkspaceField>
        </div>

        {#if formError}
          <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert">{formError}</p>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-1">
          {#if savedMessage}
            <span class="mr-auto text-xs iris-muted" role="status">{savedMessage}</span>
          {/if}
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs"
            disabled={savingDetails}
            onclick={() => resetFormFromAgent(agent)}
          >
            Cancel
          </button>
          <button
            type="submit"
            class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
            disabled={savingDetails}
          >
            {savingDetails ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </SettingGroup>

    <SettingGroup title="Remove">
      <div class="px-4 py-3.5 text-xs">
        {#if !confirmingRemove}
          <div class="flex flex-wrap items-center justify-between gap-3">
            <p class="min-w-0 flex-1 leading-relaxed iris-muted">
              Remove <span class="font-medium iris-ink">{agent.name}</span> from Iris. Sessions stay on
              the gateway, and adding the agent again brings them back.
            </p>
            <button
              type="button"
              class="iris-btn-danger shrink-0 px-3 py-1.5 text-xs"
              onclick={() => (confirmingRemove = true)}
            >
              Remove agent
            </button>
          </div>
        {:else}
          <div class="space-y-2.5">
            <p class="leading-relaxed iris-text">
              Remove <span class="font-medium iris-ink">{agent.name}</span> from Iris? Its sessions stay
              on the gateway, but Iris no longer shows them.
            </p>
            {#if formError}
              <p class="iris-tint-err rounded-lg px-3 py-2" role="alert">{formError}</p>
            {/if}
            <div class="flex items-center justify-end gap-2">
              <button
                type="button"
                class="iris-control px-3 py-1.5 text-xs"
                onclick={() => (confirmingRemove = false)}
              >
                Cancel
              </button>
              <button
                type="button"
                class="iris-btn-danger px-3 py-1.5 text-xs disabled:opacity-50"
                disabled={removing}
                onclick={() => void handleRemoveAgent()}
              >
                {removing ? 'Removing…' : 'Remove agent'}
              </button>
            </div>
          </div>
        {/if}
      </div>
    </SettingGroup>
  {/if}
</div>

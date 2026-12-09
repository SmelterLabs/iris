<script lang="ts">
  import { untrack } from 'svelte';
  import { getModelOptions } from '../ipc';
  import { modelAccessibleName } from '../modelDisplay';
  import type { ModelPickerSelection } from '../modelPicker';
  import type { FolderVerdict } from '../projectFolder';
  import { resolveSessionStartModel } from '../agentModels';
  import { modelSelectValue, parseModelSelectValue } from '../sessionDefaults';
  import { buildCreateSessionRequest, findMatchingProject } from '../sessions';
  import type {
    AgentConfig,
    AgentSettings,
    CreateSessionRequest,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    ProjectConfig,
  } from '../types';
  import FolderChooser from './FolderChooser.svelte';
  import ModelPicker from './ModelPicker.svelte';

  interface Props {
    open: boolean;
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    defaultAgentId?: string | null;
    defaultProjectPath?: string | null;
    /** True when `defaultProjectPath` came from an explicit project click or saved default rather than an agent default. */
    defaultProjectExplicit?: boolean;
    /**
     * The Agents settings. The model they give for the chosen agent is pre-selected once
     * that agent's models load.
     */
    agentSettings: AgentSettings;
    /** The shared favorites list; a star set here shows in every other model picker. */
    favoriteModels: FavoriteModel[];
    onToggleFavoriteModel: (fav: FavoriteModel) => Promise<void>;
    onClose: () => void;
    /**
     * `modelUnresolved` is true when the dialog was confirmed before the agent's models
     * were known and no model was chosen by hand; the default is then applied later.
     */
    onCreate: (
      agentId: string,
      req: CreateSessionRequest,
      info: { modelUnresolved: boolean },
    ) => Promise<void>;
  }

  let {
    open,
    hosts,
    agents,
    projects,
    defaultAgentId = null,
    defaultProjectPath = null,
    defaultProjectExplicit = false,
    agentSettings,
    favoriteModels,
    onToggleFavoriteModel,
    onClose,
    onCreate,
  }: Props = $props();

  let selectedAgentId = $state('');
  let selectedProjectPath = $state('');
  let customCwd = $state('');
  /** The custom folder the dialog opened with; it is carried over from a session, so it is not refused. */
  let customCwdBaseline = $state<string | null>(null);
  let customVerdict = $state<FolderVerdict | null>(null);
  let title = $state('');
  let selectedModel = $state('');
  let modelOptions = $state<ModelOptionsResponse | null>(null);
  let loadingModels = $state(false);
  let modelsError = $state<string | null>(null);
  let modelsReloadTick = $state(0);
  let pickerError = $state<string | null>(null);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  /** The model value filled in from the saved default, so an agent change can withdraw it. */
  let autoAppliedModel = '';
  /** The model was set by hand, which includes choosing the host's own default. */
  let modelTouched = false;
  /** True when the folder was auto-filled from the agent's default (not from a project click or user choice). */
  let folderFromAgentDefault = false;

  const selectedAgent = $derived(agents.find((a) => a.id === selectedAgentId) ?? null);
  const selectedHost = $derived(
    selectedAgent ? (hosts.find((h) => h.id === selectedAgent.hostId) ?? null) : null,
  );
  const customBlocked = $derived(Boolean(customCwd.trim()) && !customVerdict?.canUse);
  const selectedAgentHost = $derived(
    selectedAgent ? (hosts.find((h) => h.id === selectedAgent.hostId)?.name ?? selectedAgent.hostId) : null,
  );
  const pickedModel = $derived(parseModelSelectValue(selectedModel));

  function applyFolderSelection(candidatePath: string | null | undefined, allowCustomFallback: boolean) {
    const trimmed = candidatePath?.trim();
    if (!trimmed) {
      selectedProjectPath = '';
      if (allowCustomFallback) customCwd = '';
      return;
    }
    const matched = findMatchingProject(trimmed, projects);
    if (matched) {
      selectedProjectPath = matched.path;
      customCwd = '';
    } else if (allowCustomFallback) {
      selectedProjectPath = '';
      customCwd = trimmed;
    } else {
      selectedProjectPath = '';
    }
  }

  $effect(() => {
    if (open) {
      error = null;
      pickerError = null;
      title = '';
      customCwd = '';
      selectedModel = '';
      modelTouched = false;
      const initialAgent =
        agents.find((a) => a.id === defaultAgentId)?.id ?? agents[0]?.id ?? '';
      selectedAgentId = initialAgent;
      const agent = agents.find((a) => a.id === initialAgent);
      if (defaultProjectPath?.trim()) {
        applyFolderSelection(defaultProjectPath, true);
        folderFromAgentDefault = !defaultProjectExplicit;
      } else if (agent?.defaultProject?.trim()) {
        applyFolderSelection(agent.defaultProject, false);
        folderFromAgentDefault = true;
      } else {
        selectedProjectPath = '';
        folderFromAgentDefault = true;
      }
      customCwdBaseline = untrack(() => customCwd).trim() || null;
      customVerdict = null;
    }
  });

  // The model list always belongs to the agent chosen above: it is asked for again when
  // that agent changes and when the picker's refresh button is used.
  $effect(() => {
    void modelsReloadTick;
    if (!open || !selectedAgentId) return;
    let cancelled = false;
    // A default applied for the previous agent does not carry over to another gateway.
    untrack(() => {
      if (autoAppliedModel && selectedModel === autoAppliedModel) selectedModel = '';
    });
    autoAppliedModel = '';
    loadingModels = true;
    modelOptions = null;
    modelsError = null;
    getModelOptions(selectedAgentId)
      .then((res) => {
        if (!cancelled) {
          modelOptions = res;
          // Apply the default model of the Agents settings unless a model was already
          // chosen by hand.
          const agent = agents.find((a) => a.id === selectedAgentId);
          const preferred =
            agent && !modelTouched ? resolveSessionStartModel(agentSettings, agent, res) : null;
          if (preferred && !selectedModel) {
            autoAppliedModel = modelSelectValue(preferred);
            selectedModel = autoAppliedModel;
          }
        }
      })
      .catch((err) => {
        if (!cancelled) {
          modelOptions = null;
          modelsError = `Models could not be loaded: ${err instanceof Error ? err.message : String(err)}`;
        }
      })
      .finally(() => {
        if (!cancelled) loadingModels = false;
      });

    return () => {
      cancelled = true;
    };
  });

  function handlePickModel(selection: ModelPickerSelection | null) {
    selectedModel = selection ? modelSelectValue(selection) : '';
    modelTouched = true;
  }

  async function handleToggleFavorite(fav: FavoriteModel) {
    pickerError = null;
    try {
      await onToggleFavoriteModel(fav);
    } catch (err) {
      pickerError = `Could not save favorites: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  async function handleSubmit(e: SubmitEvent) {
    e.preventDefault();
    if (!selectedAgentId) {
      error = 'Select an agent first.';
      return;
    }
    submitting = true;
    error = null;
    try {
      const req = buildCreateSessionRequest({
        title,
        customCwd,
        selectedProjectPath,
        agent: selectedAgent,
        selectedModel,
      });
      await onCreate(selectedAgentId, req, {
        modelUnresolved: !modelTouched && !selectedModel && modelOptions === null,
      });
      onClose();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      submitting = false;
    }
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-center justify-center p-4"
    onclick={onClose}
  >
    <div
      class="iris-float w-full max-w-md p-5"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-sm font-semibold iris-ink">New Session</h2>
        <button
          class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
          onclick={onClose}
        >
          ×
        </button>
      </div>

      <form class="space-y-3.5 text-xs" onsubmit={handleSubmit}>
        <!-- Agent Picker (grouped by Host) -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium iris-muted">Agent</span>
          <select
            bind:value={selectedAgentId}
            onchange={() => {
              if (folderFromAgentDefault && !customCwd.trim()) {
                const a = agents.find((x) => x.id === selectedAgentId);
                applyFolderSelection(a?.defaultProject, false);
              }
            }}
            class="iris-input w-full px-2.5 py-2 text-xs"
          >
            {#each hosts as host}
              {@const hostAgents = agents.filter((a) => a.hostId === host.id)}
              {#if hostAgents.length > 0}
                <optgroup label={host.name}>
                  {#each hostAgents as agent}
                    <option value={agent.id}>
                      {agent.name}{agent.profile ? ` (/p/${agent.profile})` : ' (root)'}
                    </option>
                  {/each}
                </optgroup>
              {/if}
            {/each}
          </select>
        </label>

        <!-- Project Picker -->
        <div class="space-y-1">
          <label class="block text-[11px] font-medium iris-muted" for="iris-new-project">
            Project Folder
          </label>
          <select
            id="iris-new-project"
            bind:value={selectedProjectPath}
            onchange={() => {
              customCwd = '';
              folderFromAgentDefault = selectedProjectPath === '';
            }}
            class="iris-input w-full px-2.5 py-2 text-xs"
          >
            <option value="">
              {selectedAgent?.defaultProject
                ? `Agent default (${selectedAgent.defaultProject})`
                : 'Unassigned (no default folder)'}
            </option>
            {#each projects as p}
              <option value={p.path}>{p.name} — {p.path}</option>
            {/each}
          </select>
          <div class="pt-1">
            <FolderChooser
              host={selectedHost}
              bind:path={customCwd}
              idPrefix="iris-new-folder"
              baseline={customCwdBaseline}
              emptyText="Or choose another folder"
              pickerTitle="Choose the session folder"
              clearable
              disabled={submitting}
              onChange={(folder) => {
                if (folder.trim()) folderFromAgentDefault = false;
              }}
              onVerdict={(v) => (customVerdict = v)}
            />
          </div>
        </div>

        <!-- Optional Title -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium iris-muted">Title (optional)</span>
          <input
            bind:value={title}
            type="text"
            placeholder="Leave blank to auto-title from first message"
            class="iris-input w-full px-2.5 py-2 text-xs"
          />
        </label>

        <!-- Optional Starting Model: the shared picker, listing the chosen agent's models -->
        <div class="space-y-1">
          <label class="block text-[11px] font-medium iris-muted" for="iris-new-model">
            Starting Model {loadingModels ? '(loading…)' : '(optional)'}
          </label>
          <ModelPicker
            triggerId="iris-new-model"
            title="Starting Model"
            sourceNote={selectedAgent
              ? `Models offered by ${selectedAgent.name} on ${selectedAgentHost}`
              : null}
            defaultOption={{
              label: 'Agent default',
              hint: 'Start on the model the agent is configured to use.',
              model: modelOptions?.model ?? null,
              provider: modelOptions?.provider ?? null,
            }}
            currentModel={pickedModel?.model ?? null}
            currentProvider={pickedModel?.provider ?? null}
            options={modelOptions}
            loading={loadingModels}
            loadError={modelsError}
            favorites={favoriteModels}
            error={pickerError}
            triggerAriaLabel={pickedModel
              ? `Starting model: ${modelAccessibleName(pickedModel.model, { provider: pickedModel.provider })}. Change model`
              : 'Starting model: agent default. Change model'}
            onClose={() => (pickerError = null)}
            onRefresh={() => (modelsReloadTick += 1)}
            onToggleFavorite={(fav) => void handleToggleFavorite(fav)}
            onSelect={handlePickModel}
          />
        </div>

        {#if error}
          <div class="iris-tint-err rounded-lg px-3 py-2 text-[11px]">
            {error}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs"
            onclick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting || customBlocked}
            class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-50"
          >
            {submitting ? 'Creating…' : 'Create Session'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

<script lang="ts">
  import { untrack } from 'svelte';
  import { getModelOptions } from '../ipc';
  import { modelSelectValue, resolveDefaultModel } from '../sessionDefaults';
  import { buildCreateSessionRequest, findMatchingProject } from '../sessions';
  import type {
    AgentConfig,
    CreateSessionRequest,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    ProjectConfig,
  } from '../types';

  interface Props {
    open: boolean;
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    defaultAgentId?: string | null;
    defaultProjectPath?: string | null;
    /** True when `defaultProjectPath` came from an explicit project click or saved default rather than an agent default. */
    defaultProjectExplicit?: boolean;
    /** Pre-selected once the agent's models load, if that gateway offers it. */
    defaultModel?: FavoriteModel | null;
    onClose: () => void;
    onCreate: (agentId: string, req: CreateSessionRequest) => Promise<void>;
  }

  let {
    open,
    hosts,
    agents,
    projects,
    defaultAgentId = null,
    defaultProjectPath = null,
    defaultProjectExplicit = false,
    defaultModel = null,
    onClose,
    onCreate,
  }: Props = $props();

  let selectedAgentId = $state('');
  let selectedProjectPath = $state('');
  let customCwd = $state('');
  let title = $state('');
  let selectedModel = $state('');
  let modelOptions = $state<ModelOptionsResponse | null>(null);
  let loadingModels = $state(false);
  let submitting = $state(false);
  let error = $state<string | null>(null);
  /** The model value filled in from the saved default, so an agent change can withdraw it. */
  let autoAppliedModel = '';
  /** True when the folder was auto-filled from the agent's default (not from a project click or user choice). */
  let folderFromAgentDefault = false;

  const selectedAgent = $derived(agents.find((a) => a.id === selectedAgentId) ?? null);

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
      title = '';
      customCwd = '';
      selectedModel = '';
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
    }
  });

  $effect(() => {
    if (!open || !selectedAgentId) return;
    let cancelled = false;
    // A default applied for the previous agent does not carry over to another gateway.
    untrack(() => {
      if (autoAppliedModel && selectedModel === autoAppliedModel) selectedModel = '';
    });
    autoAppliedModel = '';
    loadingModels = true;
    modelOptions = null;
    getModelOptions(selectedAgentId)
      .then((res) => {
        if (!cancelled) {
          modelOptions = res;
          // Apply the saved default model unless a model was already chosen by hand.
          const preferred = defaultModel
            ? resolveDefaultModel({ hostId: null, agentId: null, projectId: null, model: defaultModel }, res)
            : null;
          if (preferred && !selectedModel) {
            autoAppliedModel = modelSelectValue(preferred);
            selectedModel = autoAppliedModel;
          }
        }
      })
      .catch(() => {
        if (!cancelled) {
          modelOptions = null;
        }
      })
      .finally(() => {
        if (!cancelled) loadingModels = false;
      });

    return () => {
      cancelled = true;
    };
  });

  const flattenedModels = $derived.by(() => {
    if (!modelOptions) return [] as Array<{ value: string; label: string; provider: string }>;
    const out: Array<{ value: string; label: string; provider: string }> = [];
    for (const p of modelOptions.providers) {
      if (p.authenticated === false) continue;
      const list = p.featuredModels.length > 0 ? p.featuredModels : p.models.slice(0, 12);
      for (const m of list) {
        out.push({ value: `${p.slug}::${m}`, label: `${m} (${p.name})`, provider: p.slug });
      }
    }
    // The short list above may leave out the saved default model; keep it selectable.
    if (selectedModel && !out.some((m) => m.value === selectedModel)) {
      const [slug, model] = selectedModel.split('::', 2);
      const name = modelOptions.providers.find((p) => p.slug === slug)?.name ?? slug;
      out.unshift({ value: selectedModel, label: `${model} (${name})`, provider: slug });
    }
    return out;
  });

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
      await onCreate(selectedAgentId, req);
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
          <input
            bind:value={customCwd}
            oninput={() => {
              if (customCwd.trim()) folderFromAgentDefault = false;
            }}
            type="text"
            placeholder="Or enter a custom folder path…"
            class="iris-input mt-1 w-full px-2.5 py-1.5 font-mono text-[11px]"
          />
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

        <!-- Optional Starting Model -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium iris-muted">
            Starting Model {loadingModels ? '(loading…)' : '(optional)'}
          </span>
          <select
            bind:value={selectedModel}
            class="iris-input w-full px-2.5 py-2 text-xs"
          >
            <option value="">
              Agent default{modelOptions?.model ? ` (${modelOptions.model})` : ''}
            </option>
            {#each flattenedModels as m}
              <option value={m.value}>{m.label}</option>
            {/each}
          </select>
        </label>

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
            disabled={submitting}
            class="iris-btn-primary px-3.5 py-1.5 text-xs disabled:opacity-50"
          >
            {submitting ? 'Creating…' : 'Create Session'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

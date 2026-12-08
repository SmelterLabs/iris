<script lang="ts">
  import { getModelOptions } from '../ipc';
  import { buildCreateSessionRequest, findMatchingProject } from '../sessions';
  import type {
    AgentConfig,
    CreateSessionRequest,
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
      } else if (agent?.defaultProject?.trim()) {
        applyFolderSelection(agent.defaultProject, false);
      } else {
        selectedProjectPath = '';
      }
    }
  });

  $effect(() => {
    if (!open || !selectedAgentId) return;
    let cancelled = false;
    loadingModels = true;
    modelOptions = null;
    getModelOptions(selectedAgentId)
      .then((res) => {
        if (!cancelled) {
          modelOptions = res;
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
    class="fixed inset-0 z-50 flex items-center justify-center bg-black/65 p-4 backdrop-blur-xs"
    onclick={onClose}
  >
    <div
      class="w-full max-w-md rounded-xl border border-zinc-800 bg-zinc-950 p-5 shadow-2xl"
      onclick={(e) => e.stopPropagation()}
    >
      <div class="mb-4 flex items-center justify-between">
        <h2 class="text-sm font-semibold text-zinc-100">New Session</h2>
        <button
          class="rounded px-1.5 py-0.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          onclick={onClose}
        >
          ×
        </button>
      </div>

      <form class="space-y-3.5 text-xs" onsubmit={handleSubmit}>
        <!-- Agent Picker (grouped by Host) -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-zinc-400">Agent</span>
          <select
            bind:value={selectedAgentId}
            onchange={() => {
              if (!customCwd.trim()) {
                const a = agents.find((x) => x.id === selectedAgentId);
                applyFolderSelection(a?.defaultProject, false);
              }
            }}
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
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
          <label class="block text-[11px] font-medium text-zinc-400" for="iris-new-project">
            Project Folder
          </label>
          <select
            id="iris-new-project"
            bind:value={selectedProjectPath}
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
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
            type="text"
            placeholder="Or enter a custom folder path…"
            class="mt-1 w-full rounded-md border border-zinc-800 bg-zinc-900/70 px-2.5 py-1.5 font-mono text-[11px] text-zinc-200 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
          />
        </div>

        <!-- Optional Title -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-zinc-400">Title (optional)</span>
          <input
            bind:value={title}
            type="text"
            placeholder="Leave blank to auto-title from first message"
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
          />
        </label>

        <!-- Optional Starting Model -->
        <label class="block space-y-1">
          <span class="text-[11px] font-medium text-zinc-400">
            Starting Model {loadingModels ? '(loading…)' : '(optional)'}
          </span>
          <select
            bind:value={selectedModel}
            class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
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
          <div class="rounded-md border border-red-500/40 bg-red-950/40 px-3 py-2 text-[11px] text-red-200">
            {error}
          </div>
        {/if}

        <div class="flex items-center justify-end gap-2 pt-2">
          <button
            type="button"
            class="rounded-md border border-zinc-800 bg-zinc-900 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-800"
            onclick={onClose}
          >
            Cancel
          </button>
          <button
            type="submit"
            disabled={submitting}
            class="rounded-md bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {submitting ? 'Creating…' : 'Create Session'}
          </button>
        </div>
      </form>
    </div>
  </div>
{/if}

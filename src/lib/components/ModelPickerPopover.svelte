<script lang="ts">
  import type { ModelOptionsResponse, ModelProviderOption } from '../types';

  interface Props {
    open: boolean;
    currentModel: string | null;
    currentProvider: string | null;
    options: ModelOptionsResponse | null;
    loading: boolean;
    saving: boolean;
    error: string | null;
    onClose: () => void;
    onRefresh: () => void;
    onSelect: (selection: {
      provider: string;
      model: string;
      reasoningEffort?: string;
    }) => Promise<void>;
  }

  let {
    open,
    currentModel,
    currentProvider,
    options,
    loading,
    saving,
    error,
    onClose,
    onRefresh,
    onSelect,
  }: Props = $props();

  let search = $state('');
  let showUnauthenticated = $state(false);
  let reasoningEffort = $state<string>('');

  const EFFORT_LEVELS = [
    { value: '', label: 'Default' },
    { value: 'none', label: 'Off' },
    { value: 'low', label: 'Low' },
    { value: 'medium', label: 'Med' },
    { value: 'high', label: 'High' },
  ];

  $effect(() => {
    if (open) {
      search = '';
    }
  });

  function sortProviders(providers: ModelProviderOption[]): ModelProviderOption[] {
    return [...providers].sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      const aAuth = a.authenticated === true || a.isUserDefined;
      const bAuth = b.authenticated === true || b.isUserDefined;
      if (aAuth !== bAuth) return aAuth ? -1 : 1;
      return a.name.localeCompare(b.name, undefined, { sensitivity: 'base' });
    });
  }

  const filteredProviders = $derived.by(() => {
    if (!options) return [] as Array<{ provider: ModelProviderOption; models: string[] }>;
    const q = search.trim().toLowerCase();
    const sorted = sortProviders(options.providers);
    const out: Array<{ provider: ModelProviderOption; models: string[] }> = [];

    for (const p of sorted) {
      if (!showUnauthenticated && p.authenticated === false && !p.isCurrent && !p.isUserDefined) {
        continue;
      }
      const pool = p.models.length > 0 ? p.models : p.featuredModels;
      const matched = q
        ? pool.filter(
            (m) =>
              m.toLowerCase().includes(q) ||
              p.name.toLowerCase().includes(q) ||
              p.slug.toLowerCase().includes(q),
          )
        : p.featuredModels.length > 0
          ? [...new Set([...p.featuredModels, ...pool.slice(0, 15)])]
          : pool.slice(0, 20);

      if (matched.length > 0) {
        out.push({ provider: p, models: matched });
      }
    }
    return out;
  });

  async function pick(providerSlug: string, modelId: string) {
    await onSelect({
      provider: providerSlug,
      model: modelId,
      reasoningEffort: reasoningEffort || undefined,
    });
    onClose();
  }
</script>

{#if open}
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div
    class="fixed inset-0 z-50 flex items-start justify-center bg-black/50 pt-16 backdrop-blur-xs"
    onclick={onClose}
  >
    <div
      class="flex max-h-[72vh] w-full max-w-lg flex-col rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl"
      onclick={(e) => e.stopPropagation()}
    >
      <!-- Header -->
      <div class="flex items-center justify-between border-b border-zinc-800/80 px-4 py-2.5">
        <div>
          <h3 class="text-xs font-semibold text-zinc-100">Session Model &amp; Provider</h3>
          <p class="text-[11px] text-zinc-500">
            Active: <span class="font-mono text-zinc-300">{currentModel ?? options?.model ?? 'default'}</span>
            {#if currentProvider || options?.provider}
              <span class="text-zinc-500">({currentProvider ?? options?.provider})</span>
            {/if}
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          <button
            class="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            onclick={onRefresh}
            disabled={loading}
          >
            {loading ? '…' : '↻'}
          </button>
          <button
            class="rounded px-1.5 py-0.5 text-sm text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
            onclick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      <!-- Search + Reasoning Effort Controls -->
      <div class="space-y-2 border-b border-zinc-800/80 px-4 py-2.5">
        <!-- svelte-ignore a11y_autofocus -->
        <input
          autofocus
          bind:value={search}
          type="text"
          placeholder="Search models or providers (Claude, Codex, Antigravity, Gemini, Qwen)…"
          class="w-full rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-500 focus:outline-none"
        />

        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div class="flex items-center gap-1">
            <span class="text-[10px] uppercase tracking-wider text-zinc-500">Reasoning:</span>
            {#each EFFORT_LEVELS as lvl}
              <button
                type="button"
                class="rounded px-1.5 py-0.5 text-[10px] transition {reasoningEffort === lvl.value
                  ? 'bg-indigo-600 text-white'
                  : 'bg-zinc-900 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200'}"
                onclick={() => (reasoningEffort = lvl.value)}
              >
                {lvl.label}
              </button>
            {/each}
          </div>

          <label class="flex cursor-pointer items-center gap-1.5 text-[10px] text-zinc-400">
            <input
              type="checkbox"
              bind:checked={showUnauthenticated}
              class="accent-indigo-500"
            />
            Show unconfigured
          </label>
        </div>
      </div>

      {#if error}
        <div class="border-b border-red-500/30 bg-red-950/40 px-4 py-2 text-[11px] text-red-200">
          {error}
        </div>
      {/if}

      <!-- Provider & Model List -->
      <div class="flex-1 overflow-y-auto px-3 py-2">
        {#if loading && !options}
          <p class="p-4 text-center text-xs text-zinc-500">Loading available providers…</p>
        {:else if filteredProviders.length === 0}
          <p class="p-4 text-center text-xs text-zinc-500">No matching models found.</p>
        {:else}
          <div class="space-y-3">
            {#each filteredProviders as group (group.provider.slug)}
              <div>
                <div class="mb-1 flex items-center justify-between px-1.5">
                  <div class="flex items-center gap-1.5">
                    <span class="text-[11px] font-semibold text-zinc-300">
                      {group.provider.name}
                    </span>
                    <span class="font-mono text-[10px] text-zinc-500">{group.provider.slug}</span>
                  </div>
                  <div class="flex items-center gap-1 text-[10px]">
                    {#if group.provider.isCurrent}
                      <span class="rounded bg-indigo-500/20 px-1.5 py-0.5 text-indigo-300">
                        default
                      </span>
                    {/if}
                    {#if group.provider.authenticated === true}
                      <span class="rounded bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                        connected
                      </span>
                    {:else if group.provider.isUserDefined}
                      <span class="rounded bg-sky-500/15 px-1.5 py-0.5 text-sky-300">
                        custom
                      </span>
                    {/if}
                  </div>
                </div>

                <div class="space-y-0.5">
                  {#each group.models as modelId (group.provider.slug + ':' + modelId)}
                    {@const isActive =
                      currentModel === modelId &&
                      (!currentProvider || currentProvider === group.provider.slug)}
                    <button
                      type="button"
                      disabled={saving}
                      class="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-xs transition {isActive
                        ? 'bg-indigo-600/25 text-indigo-200 ring-1 ring-indigo-500/50'
                        : 'text-zinc-300 hover:bg-zinc-900 hover:text-zinc-100'} disabled:opacity-50"
                      onclick={() => pick(group.provider.slug, modelId)}
                    >
                      <span class="truncate font-mono text-[11px]">{modelId}</span>
                      {#if isActive}
                        <span class="ml-2 shrink-0 text-[10px] text-indigo-300">active</span>
                      {/if}
                    </button>
                  {/each}
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    </div>
  </div>
{/if}

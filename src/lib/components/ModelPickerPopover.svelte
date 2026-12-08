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
    class="iris-modal-backdrop fixed inset-0 z-50 flex items-start justify-center pt-16"
    onclick={onClose}
  >
    <div
      class="iris-float flex max-h-[72vh] w-full max-w-lg flex-col"
      onclick={(e) => e.stopPropagation()}
    >
      <!-- Header -->
      <div class="iris-hairline-b flex items-center justify-between px-4 py-2.5">
        <div>
          <h3 class="text-xs font-semibold iris-ink">Session Model &amp; Provider</h3>
          <p class="text-[11px] iris-dim">
            Active: <span class="font-mono iris-text">{currentModel ?? options?.model ?? 'default'}</span>
            {#if currentProvider || options?.provider}
              <span class="iris-dim">({currentProvider ?? options?.provider})</span>
            {/if}
          </p>
        </div>
        <div class="flex items-center gap-1.5">
          <button
            class="iris-control px-2 py-1 text-[11px]"
            onclick={onRefresh}
            disabled={loading}
          >
            {loading ? '…' : '↻'}
          </button>
          <button
            class="iris-wash-hover rounded px-1.5 py-0.5 text-sm iris-dim"
            onclick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      <!-- Search + Reasoning Effort Controls -->
      <div class="iris-hairline-b space-y-2 px-4 py-2.5">
        <!-- svelte-ignore a11y_autofocus -->
        <input
          autofocus
          bind:value={search}
          type="text"
          placeholder="Search models or providers (Claude, Codex, Antigravity, Gemini, Qwen)…"
          class="iris-input w-full px-2.5 py-1.5 text-xs"
        />

        <div class="flex flex-wrap items-center justify-between gap-2 text-[11px]">
          <div class="flex items-center gap-1">
            <span class="text-[10px] uppercase tracking-wider iris-dim">Reasoning:</span>
            {#each EFFORT_LEVELS as lvl}
              <button
                type="button"
                class="px-2 py-0.5 text-[10px] {reasoningEffort === lvl.value
                  ? 'iris-pill-active font-medium'
                  : 'iris-pill'}"
                onclick={() => (reasoningEffort = lvl.value)}
              >
                {lvl.label}
              </button>
            {/each}
          </div>

          <label class="flex cursor-pointer items-center gap-1.5 text-[10px] iris-muted">
            <input
              type="checkbox"
              bind:checked={showUnauthenticated}
              style="accent-color: var(--accent);"
            />
            Show unconfigured
          </label>
        </div>
      </div>

      {#if error}
        <div class="iris-tint-err px-4 py-2 text-[11px]">
          {error}
        </div>
      {/if}

      <!-- Provider & Model List -->
      <div class="flex-1 overflow-y-auto px-3 py-2">
        {#if loading && !options}
          <p class="p-4 text-center text-xs iris-dim">Loading available providers…</p>
        {:else if filteredProviders.length === 0}
          <p class="p-4 text-center text-xs iris-dim">No matching models found.</p>
        {:else}
          <div class="space-y-3">
            {#each filteredProviders as group (group.provider.slug)}
              <div>
                <div class="mb-1 flex items-center justify-between px-1.5">
                  <div class="flex items-center gap-1.5">
                    <span class="text-[11px] font-semibold iris-ink">
                      {group.provider.name}
                    </span>
                    <span class="font-mono text-[10px] iris-dim">{group.provider.slug}</span>
                  </div>
                  <div class="flex items-center gap-1 text-[10px]">
                    {#if group.provider.isCurrent}
                      <span class="iris-tint-accent rounded-full px-1.5 py-0.5">
                        default
                      </span>
                    {/if}
                    {#if group.provider.authenticated === true}
                      <span class="iris-tint-ok rounded-full px-1.5 py-0.5">
                        connected
                      </span>
                    {:else if group.provider.isUserDefined}
                      <span class="iris-tint-info rounded-full px-1.5 py-0.5">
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
                      class="flex w-full items-center justify-between px-2.5 py-1.5 text-left text-xs {isActive
                        ? 'iris-row-selected'
                        : 'iris-row'} disabled:opacity-50"
                      onclick={() => pick(group.provider.slug, modelId)}
                    >
                      <span class="truncate font-mono text-[11px]">{modelId}</span>
                      {#if isActive}
                        <span class="ml-2 shrink-0 text-[10px] iris-accent-ink">active</span>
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

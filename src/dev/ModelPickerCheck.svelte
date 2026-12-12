<script lang="ts">
  import ModelPicker from '../lib/components/ModelPicker.svelte';
  import { toggleFavorite, type ModelPickerSelection } from '../lib/modelPicker';
  import type { FavoriteModel, ModelOptionsResponse, ModelProviderOption } from '../lib/types';

  /**
   * Sample answer of a gateway: several labs, a custom endpoint whose levels the gateway
   * declares itself, a model without a reasoning control, and providers that are not
   * connected. Query parameters: `?favorites=0` starts without favorites, `?list=loading`,
   * `?list=error` and `?list=empty` show the states of the list, `?default=1` starts the
   * composer picker on the agent's default.
   */
  function provider(overrides: Partial<ModelProviderOption> & { slug: string }): ModelProviderOption {
    return {
      name: overrides.slug,
      isCurrent: false,
      isUserDefined: false,
      authenticated: true,
      models: [],
      featuredModels: [],
      ...overrides,
    };
  }

  const OPTIONS: ModelOptionsResponse = {
    model: 'claude-opus-5-5',
    provider: 'anthropic',
    providers: [
      provider({
        slug: 'anthropic',
        name: 'Anthropic',
        isCurrent: true,
        models: [
          'claude-fable-5-2',
          'claude-opus-5-5',
          'claude-sonnet-5-5',
          'claude-haiku-5-5',
          'claude-opus-4-6',
          'claude-haiku-4-5-20251001',
        ],
      }),
      provider({
        slug: 'openai-codex',
        name: 'OpenAI Codex',
        models: ['gpt-6.3-astra', 'gpt-6.2-sol', 'gpt-6.1-terra', 'gpt-6-luna', 'gpt-5.5'],
      }),
      provider({
        slug: 'gemini',
        name: 'Google Gemini',
        models: ['gemini-4-neon', 'gemini-4-argon', 'gemini-3.1-pro-preview', 'gemini-2.5-flash'],
      }),
      provider({
        slug: 'xai',
        name: 'xAI',
        models: ['grok-4.7', 'grok-4.6', 'grok-4.20-0309-non-reasoning'],
        capabilities: { 'grok-4.20-0309-non-reasoning': { reasoning: false } },
      }),
      provider({ slug: 'deepseek', name: 'DeepSeek', models: ['deepseek-v4-pro', 'deepseek-flash'] }),
      provider({ slug: 'zai', name: 'Z.AI', models: ['glm-5.3', 'glm-5.2', 'glm-4.7'] }),
      provider({
        slug: 'openrouter',
        name: 'OpenRouter',
        models: ['anthropic/claude-fable-5.2', 'openai/gpt-6.2-sol', 'moonshotai/kimi-k3', 'meta/muse-wonder-1.0'],
        capabilities: {
          'anthropic/claude-fable-5.2': { reasoning: true, can_disable_reasoning: false },
          'openai/gpt-6.2-sol': { reasoning: true, can_disable_reasoning: false },
        },
      }),
      provider({
        slug: 'local-lab',
        name: 'Local Lab',
        isUserDefined: true,
        authenticated: null,
        models: ['lab-reasoner-27b', 'lab-writer-9b'],
        capabilities: {
          'lab-reasoner-27b': { reasoning: true, reasoning_efforts: ['none', 'low', 'high', 'xhigh'] },
        },
      }),
      ...['Fireworks', 'Hugging Face', 'Mistral', 'Novita', 'NVIDIA', 'Vertex'].map((name) =>
        provider({
          slug: name.toLowerCase().replace(' ', '-'),
          name,
          authenticated: false,
          models: name === 'Mistral' ? ['mistral-large-3'] : [],
        }),
      ),
    ],
  };

  const params = new URLSearchParams(window.location.search);
  const listState = params.get('list');
  const options = listState === 'loading' || listState === 'error' ? null : listState === 'empty'
    ? { model: null, provider: null, providers: [] }
    : OPTIONS;

  let favorites = $state<FavoriteModel[]>(
    params.get('favorites') === '0'
      ? []
      : [
          { provider: 'anthropic', model: 'claude-fable-5-2' },
          { provider: 'openai-codex', model: 'gpt-6.2-sol' },
          { provider: 'gemini', model: 'gemini-4-neon' },
          { provider: 'deepseek', model: 'deepseek-v4-pro' },
        ],
  );

  // The composer's session: what a pick sends, as App.svelte keeps it.
  const startOnDefault = params.get('default') === '1';
  let model = $state<string | null>(startOnDefault ? null : 'claude-fable-5-2');
  let providerSlug = $state<string | null>(startOnDefault ? null : 'anthropic');
  let effort = $state<string | null>(startOnDefault ? null : 'high');
  let composerOpen = $state(params.get('open') === 'composer');
  let log = $state<string[]>([]);

  function selectForSession(selection: ModelPickerSelection | null) {
    model = selection?.model ?? null;
    providerSlug = selection?.provider ?? null;
    effort = selection?.reasoningEffort ?? null;
    log = [
      selection
        ? `${selection.provider} / ${selection.model} / ${selection.reasoningEffort ?? 'no level'}`
        : 'agent default',
      ...log,
    ].slice(0, 6);
  }

  // The settings field: a model only.
  let settingsModel = $state<FavoriteModel | null>({ provider: 'openai-codex', model: 'gpt-6.3-astra' });
  let settingsOpen = $state(params.get('open') === 'settings');

  function toggle(fav: FavoriteModel) {
    favorites = toggleFavorite(favorites, fav);
  }
</script>

<div class="flex h-screen flex-col" style="background: var(--bg, #14121f);">
  <main class="min-h-0 flex-1 space-y-6 overflow-y-auto p-6 text-xs iris-text">
    <header>
      <h1 class="text-sm font-semibold iris-ink">Model picker</h1>
      <p class="iris-dim">
        The composer's picker is at the bottom of the window; a settings field is below. Sample data, no gateway.
      </p>
    </header>

    <section class="iris-card max-w-md space-y-2 p-3" aria-label="Settings field">
      <label for="check-settings-model" class="block text-[11px] font-medium iris-ink">Default model</label>
      <ModelPicker
        bind:open={settingsOpen}
        triggerId="check-settings-model"
        title="Default model"
        sourceNote="Models of agent-alpha on Local Host"
        currentModel={settingsModel?.model ?? null}
        currentProvider={settingsModel?.provider ?? null}
        defaultOption={{ label: 'Host default', hint: 'Whatever the host is configured to use.' }}
        {options}
        loading={listState === 'loading'}
        loadError={listState === 'error' ? 'Models could not be loaded: the gateway is offline.' : null}
        {favorites}
        onRefresh={() => {}}
        onToggleFavorite={toggle}
        onSelect={(selection) => {
          settingsModel = selection ? { provider: selection.provider, model: selection.model } : null;
        }}
      />
    </section>

    <section aria-label="What the composer picker sent" class="max-w-md">
      <h2 class="mb-1 text-[11px] font-medium iris-ink">Sent by the composer picker</h2>
      {#if log.length === 0}
        <p class="iris-dim">Nothing yet.</p>
      {:else}
        <ol class="space-y-0.5 font-mono text-[11px]" data-check-log>
          {#each log as line, i (i)}
            <li class={i === 0 ? 'iris-ink' : 'iris-dim'}>{line}</li>
          {/each}
        </ol>
      {/if}
    </section>
  </main>

  <footer class="iris-composer shrink-0 p-3" aria-label="Composer">
    <div class="iris-input mb-2 px-3 py-2 text-xs iris-dim">Message the agent…</div>
    <div class="flex items-center gap-2">
      <ModelPicker
        bind:open={composerOpen}
        title="Session Model & Provider"
        activeLabel="active"
        showReasoning
        reasoningEffort={effort}
        prefer="above"
        defaultOption={startOnDefault
          ? {
              label: 'Agent default',
              triggerOrder: 'model-only',
              hint: 'Start on the model the agent is configured to use.',
              model: OPTIONS.model,
              provider: OPTIONS.provider,
            }
          : null}
        currentModel={model}
        currentProvider={providerSlug}
        {options}
        loading={listState === 'loading'}
        loadError={listState === 'error' ? 'Models could not be loaded: the gateway is offline.' : null}
        {favorites}
        placeholder="Model"
        triggerSize="dense"
        showProvider={false}
        triggerClass="iris-control inline-flex max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px]"
        triggerOpenClass="iris-control-active inline-flex max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px]"
        onRefresh={() => {}}
        onToggleFavorite={toggle}
        onSelect={selectForSession}
      />
      <span class="text-[10px] iris-dim">/skills · /model · /fork · /stop</span>
    </div>
  </footer>
</div>

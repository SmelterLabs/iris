<script lang="ts">
  import { onDestroy } from 'svelte';
  import VoiceModelNote from '../../components/VoiceModelNote.svelte';
  import { labelModels, modelDisplayName, modelTooltip } from '../../modelDisplay';
  import type { AgentConfig } from '../../types';
  import { CALL_ENGINES, engineChoices, type CallEngine } from '../../voice/engines';
  import { playVoicePreview, type VoicePreview } from '../../voice/preview';
  import { voiceModelNews } from '../../voice/modelNews.svelte';
  import {
    fetchGeminiLiveModels,
    fetchVoiceLiveStatus,
    isLiveEngineMode,
    LIVE_ENGINE_MODES,
    LIVE_ENGINE_SIGN_IN,
    LIVE_ENGINE_VENDOR,
    voiceLive,
    type GeminiLiveModels,
    type LiveAuthMode,
    type LiveEngineMode,
    type VoiceChatMode,
    type VoiceLiveStatus,
  } from '../../voice/types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';

  /**
   * Voice tab on an agent's page: default voice engine, and one engine panel at a time
   * (readiness, credential preference, voice picker — shown once — and audio preview).
   *
   * Mounted only while the Voice tab is open, so voice status is requested lazily and any
   * playing preview stops automatically when leaving the tab or closing Settings.
   */
  interface Props {
    agent: AgentConfig;
    onOpenSection?: (id: string) => void;
  }

  let { agent, onOpenSection }: Props = $props();

  /** ChatGPT sign-in uses Codex's voice catalog (`gpt-live-…-codex`); API keys use OpenAI's Live catalog. */
  const GPT_LIVE_CHATGPT_VOICES = [
    'sol', 'arbor', 'breeze', 'cove', 'ember', 'juniper', 'maple', 'spruce', 'vale',
  ] as const;

  const ENGINES: Record<
    LiveEngineMode,
    { name: string; block: string; voices: readonly string[]; note: string }
  > = {
    'gpt-live': {
      name: 'GPT-Live',
      block: 'gpt_live',
      voices: [
        'marin', 'cedar', 'quartz', 'ripple', 'vesper', 'willow', 'stone', 'gleam',
        'bossa', 'tempo', 'beacon', 'delta', 'cinder',
      ],
      note: 'An OpenAI API key is the route OpenAI documents for other apps. The ChatGPT sign-in route is not documented by OpenAI and may change.',
    },
    'grok-live': {
      name: 'Grok Voice',
      block: 'grok_live',
      voices: ['ara', 'eve', 'rex', 'sal', 'leo'],
      note: "On an xAI sign-in (SuperGrok / X Premium+) a call uses the plan's allowance.",
    },
    'gemini-live': {
      name: 'Gemini Live',
      block: 'gemini_live',
      voices: [
        'Zephyr', 'Puck', 'Charon', 'Kore', 'Fenrir', 'Leda', 'Orus', 'Aoede', 'Callirrhoe', 'Autonoe',
        'Enceladus', 'Iapetus', 'Umbriel', 'Algieba', 'Despina', 'Erinome', 'Algenib', 'Rasalgethi',
        'Laomedeia', 'Achernar', 'Alnilam', 'Schedar', 'Gacrux', 'Pulcherrima', 'Achird',
        'Zubenelgenubi', 'Vindemiatrix', 'Sadachbia', 'Sadaltager', 'Sulafat',
      ],
      note: 'Needs a Gemini API key; no Google plan covers it.',
    },
    'elevenlabs-live': {
      name: 'ElevenLabs',
      block: 'elevenlabs_live',
      voices: [],
      note: 'Needs an ElevenLabs API key.',
    },
  };

  const AUTH_LABELS: Record<LiveAuthMode, string> = {
    auto: 'Automatic',
    subscription: 'Sign-in',
    api_key: 'API key',
    nous: 'Nous credits',
  };

  let status = $state<VoiceLiveStatus | null>(null);
  let loading = $state(false);
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  /** The engine tab being looked at; null follows the default engine. */
  let viewedEngine = $state<LiveEngineMode | null>(null);
  let requestSeq = 0;
  let geminiModels = $state<GeminiLiveModels | null>(null);

  // ── Preview ────────────────────────────────────────────────────────────────
  let preview = $state<{ engine: CallEngine; voice: string; phase: 'loading' | 'playing' } | null>(null);
  let previewError = $state<{ engine: CallEngine; message: string } | null>(null);
  let previewHandle: VoicePreview | null = null;

  function stopPreview() {
    previewHandle?.stop();
    previewHandle = null;
    preview = null;
  }

  function togglePreview(engine: CallEngine, voice: string) {
    const again = preview?.engine === engine && preview.voice === voice;
    stopPreview();
    previewError = null;
    if (again) return;
    const handle = playVoicePreview(agent.id, engine, voice, () => {
      if (previewHandle === handle) preview = { engine, voice, phase: 'playing' };
    });
    previewHandle = handle;
    preview = { engine, voice, phase: 'loading' };
    handle.done
      .catch((err: Error) => {
        if (previewHandle === handle) previewError = { engine, message: err.message };
      })
      .finally(() => {
        if (previewHandle === handle) {
          previewHandle = null;
          preview = null;
        }
      });
  }

  // Leaving the Voice tab, switching agents, or closing Settings stops any playing sample.
  onDestroy(stopPreview);

  // ── Status ─────────────────────────────────────────────────────────────────
  async function load(target: string) {
    const seq = ++requestSeq;
    loading = true;
    const answer = await fetchVoiceLiveStatus(target);
    if (seq !== requestSeq) return;
    status = answer;
    loading = false;
    voiceModelNews.record(agent.hostId, target, answer);
  }

  $effect(() => {
    const id = agent.id;
    stopPreview();
    status = null;
    saveError = null;
    previewError = null;
    viewedEngine = null;
    void load(id);
  });

  async function change(key: string, value: string) {
    const { id: target, hostId } = agent;
    stopPreview();
    saving = true;
    saveError = null;
    try {
      await voiceLive(target, 'configure', { key, value });
    } catch (err) {
      saveError = `Could not save: ${err instanceof Error ? err.message : String(err)}`;
    }
    const seq = ++requestSeq;
    const answer = await fetchVoiceLiveStatus(target);
    saving = false;
    voiceModelNews.record(hostId, target, answer, true);
    if (seq !== requestSeq) return;
    status = answer;
    window.dispatchEvent(
      new CustomEvent('iris-voice-settings-changed', {
        detail: { agentId: target, key, status: answer },
      }),
    );
  }

  function engineVoices(engine: LiveEngineMode, model: string): readonly string[] {
    if (engine === 'gpt-live' && model.endsWith('-codex')) return GPT_LIVE_CHATGPT_VOICES;
    return ENGINES[engine].voices;
  }

  const rows = $derived(
    LIVE_ENGINE_MODES.flatMap((engine) => {
      const row = status?.engines[engine];
      return row
        ? [
            {
              engine,
              row,
              ...ENGINES[engine],
              voices: engineVoices(engine, row.model),
              signIn: LIVE_ENGINE_SIGN_IN[engine],
            },
          ]
        : [];
    }),
  );

  const choices = $derived(status ? engineChoices(status).choices : []);

  const defaultEngine = $derived<LiveEngineMode | null>(
    !status
      ? null
      : isLiveEngineMode(status.selected)
        ? status.selected
        : isLiveEngineMode(status.mode)
          ? status.mode
          : null,
  );
  const defaultRow = $derived(rows.find((r) => r.engine === defaultEngine) ?? null);
  const shown = $derived(rows.find((r) => r.engine === viewedEngine) ?? defaultRow ?? rows[0] ?? null);

  // Google's list needs the key, and is asked for only where it is shown.
  const geminiListed = $derived(shown?.engine === 'gemini-live' && shown.row.available);
  $effect(() => {
    const id = agent.id;
    geminiModels = null;
    if (!geminiListed) return;
    void fetchGeminiLiveModels(id).then((list) => {
      if (agent.id === id) geminiModels = list;
    });
  });

  /** Hermes's own choice first (stored as no choice, so it moves with Hermes), then the others. */
  const geminiChoices = $derived.by(() => {
    if (!geminiModels || !shown) return [];
    const { default: standard, models } = geminiModels;
    const others = models.filter((m) => m.id !== standard);
    const current = shown.row.model;
    if (current && current !== standard && !others.some((m) => m.id === current)) others.unshift({ id: current, label: '' });
    const labels = labelModels(others.map((m) => ({ model: m.id, provider: 'gemini', displayName: m.label })));
    return [
      { value: '', label: `Hermes default (${modelDisplayName(standard)})` },
      ...others.map((m, i) => ({ value: m.id, label: labels[i].label })),
    ];
  });

  const engineOptions = $derived<Array<{ value: VoiceChatMode; label: string; title?: string }>>([
    { value: 'auto', label: 'Automatic', title: 'The first engine that has a credential' },
    ...rows.map(({ engine, name, row }) => ({ value: engine, label: name, title: row.reason ?? undefined })),
    {
      value: 'chained',
      label: 'Chained',
      title: 'Turn-by-turn voice (speech-to-text → chat model → text-to-speech) instead of a live voice model. Used by other Hermes clients; Iris only places live calls.',
    },
  ]);

  const nextCall = $derived.by(() => {
    if (!status) return '';
    const { choices: list, chosen } = engineChoices(status);
    const inIris = chosen?.available
      ? `The next call in Iris runs on ${chosen.name}, on ${chosen.source ?? 'its credential'}.`
      : 'No engine Iris can call is ready, so the voice button cannot start a call.';
    if (chosen?.available && chosen.engine === status.mode) return inIris;
    const stored = list.find((choice) => choice.engine === status?.mode);
    const resolved =
      status.mode === 'chained'
        ? 'Chained is turn-by-turn voice (speech-to-text, then your chat model, then text-to-speech) for other Hermes clients; Iris only places live calls.'
        : !stored
          ? `Iris cannot place a call on ${ENGINES[status.mode].name} yet.`
          : stored.webviewLimit
            ? `${stored.reason}.`
            : `${stored.name} is not ready.`;
    return `${resolved} ${inIris}`;
  });

  function voiceList(voices: readonly string[], current: string): readonly string[] {
    return voices.includes(current) || !current ? voices : [current, ...voices];
  }

  function previewBlock(engine: LiveEngineMode): string | null {
    if (!(engine in CALL_ENGINES)) return 'Iris cannot play this engine yet.';
    const choice = choices.find((c) => c.engine === engine);
    if (!choice) return 'The gateway does not report this engine.';
    return choice.available ? null : `Not ready: ${choice.reason ?? 'the gateway gave no reason'}.`;
  }

  function selectTab(engine: LiveEngineMode) {
    if (shown?.engine !== engine) stopPreview();
    previewError = null;
    viewedEngine = engine;
  }

  function tabKeydown(e: KeyboardEvent) {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (step === 0 || !shown) return;
    e.preventDefault();
    const index = rows.findIndex((r) => r.engine === shown?.engine);
    const next = rows[(index + step + rows.length) % rows.length];
    selectTab(next.engine);
    const list = e.currentTarget as HTMLElement;
    queueMicrotask(() => list.querySelector<HTMLElement>(`[data-voice-tab="${next.engine}"]`)?.focus());
  }
</script>

{#snippet previewButton(engine: LiveEngineMode, voice: string)}
  {@const blocked = previewBlock(engine)}
  {@const mine = preview?.engine === engine && preview.voice === voice ? preview : null}
  <button
    type="button"
    class="inline-flex items-center gap-1.5 px-2.5 py-1 text-xs disabled:cursor-not-allowed disabled:opacity-50 {mine ? 'iris-control-active' : 'iris-control'}"
    disabled={blocked !== null || (!voice && engine !== 'gpt-live')}
    aria-pressed={mine !== null}
    title={blocked ??
      (mine
        ? 'Stop the sample'
        : `Play a short sample of ${voice || 'the default voice'} on this engine's sign-in or API key.`)}
    data-voice-preview={engine}
    data-phase={mine?.phase ?? 'idle'}
    onclick={() => togglePreview(engine as CallEngine, voice)}
  >
    {#if mine?.phase === 'loading'}
      <span class="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden="true"></span>
      Connecting…
    {:else if mine?.phase === 'playing'}
      <span class="inline-block h-2 w-2 animate-pulse rounded-sm bg-current" aria-hidden="true"></span>
      Playing · Stop
    {:else}
      <svg viewBox="0 0 12 12" class="h-2.5 w-2.5" aria-hidden="true"><path d="M3 1.5v9l7.5-4.5z" fill="currentColor" /></svg>
      Preview
    {/if}
  </button>
{/snippet}

{#if !status}
  <SettingGroup title="Voice">
    <p class="px-4 py-3.5 text-xs iris-muted" data-voice-empty>
      {#if loading}
        Asking the gateway…
      {:else}
        The gateway of {agent.name} offers no live voice. Voice calls need a gateway on this
        computer that Iris reaches over its session connection, and a Hermes version that has
        live voice.
      {/if}
    </p>
  </SettingGroup>
{:else}
  <div class="space-y-6" inert={saving} data-voice-agent={agent.id}>
    <SettingGroup title="Voice calls" note="Stored in this agent's Hermes profile." data-voice-default>
      <SettingRow label="Engine" description={nextCall}>
        <ChoiceGroup
          label="Default voice engine"
          value={status.selected}
          choices={engineOptions}
          onChange={(mode) => {
            viewedEngine = isLiveEngineMode(mode) ? mode : null;
            void change('voice.voice_chat_mode', mode);
          }}
        />
      </SettingRow>
    </SettingGroup>

    {#if rows.length > 0 && shown}
      <div class="space-y-2.5">
        <!-- svelte-ignore a11y_interactive_supports_focus -->
        <div
          role="tablist"
          aria-label="Voice engines"
          aria-orientation="horizontal"
          class="flex flex-wrap gap-1.5"
          onkeydown={tabKeydown}
        >
          {#each rows as { engine, name, row } (engine)}
            {@const selected = engine === shown.engine}
            <button
              type="button"
              role="tab"
              id="voice-tab-{engine}"
              aria-selected={selected}
              aria-controls="voice-panel"
              tabindex={selected ? 0 : -1}
              class="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs {selected ? 'iris-control-active font-medium' : 'iris-control'}"
              data-voice-tab={engine}
              title={row.available ? `Ready on ${row.source ?? 'its credential'}` : `Not ready: ${row.reason ?? 'the gateway gave no reason'}`}
              onclick={() => selectTab(engine)}
            >
              <span class="h-1.5 w-1.5 shrink-0 rounded-full {row.available ? 'iris-dot-ok' : 'iris-dot-warn'}" aria-hidden="true"></span>
              {name}
              {#if engine === defaultEngine}
                <span class="rounded px-1 text-scaled-[10px] iris-tint-info" data-voice-default-mark>Default</span>
              {/if}
            </button>
          {/each}
        </div>

        {#key shown.engine}
          {@const { engine, row, name, block, voices, note, signIn } = shown}
          <div
            role="tabpanel"
            id="voice-panel"
            aria-labelledby="voice-tab-{engine}"
            class="space-y-3"
            data-voice-panel={engine}
          >
            <SettingGroup label={name}>
              <SettingRow
                label={name}
                description="{row.available
                  ? `Ready on ${row.source ?? 'its credential'}.`
                  : `Not ready: ${row.reason ?? 'the gateway gave no reason'}.`}{row.credentials
                  ? ` ${signIn ? `${signIn.account} sign-in ${row.credentials.subscription ? 'held' : 'not held'}, ` : ''}API key ${row.credentials.apiKey ? 'held' : 'not held'}.`
                  : ''}{voices.length === 0
                  ? [row.model && ` Model: ${modelDisplayName(row.model)}`, row.voice && `${row.model ? ', voice' : ' Voice'}: ${row.voice}`]
                      .filter(Boolean)
                      .join('') + (row.model || row.voice ? '.' : '')
                  : ''} {note}{engine in CALL_ENGINES
                  ? ''
                  : ' Iris cannot place a call on this engine yet; other Hermes clients can.'}"
              >
                <span
                  class="rounded px-1.5 py-0.5 text-scaled-[11px] font-medium {row.available ? 'iris-tint-ok' : 'iris-tint-warn'}"
                  data-voice-engine={engine}
                >
                  {row.available ? 'Ready' : 'Not ready'}
                </span>
                {#if row.model}
                  <span
                    class="max-w-[14rem] truncate rounded px-1.5 py-0.5 text-scaled-[11px] iris-tint-info"
                    title="The voice model a call on {name} runs on: {modelTooltip(row.model)}"
                    data-voice-model={engine}
                  >
                    {modelDisplayName(row.model)}
                  </span>
                {/if}
                {#if signIn && row.credentials?.subscription === false}
                  <button
                    type="button"
                    class="iris-control px-2.5 py-1 text-xs"
                    title="Opens Providers & accounts, where sign-ins are managed"
                    onclick={() => onOpenSection?.('models-providers')}
                  >
                    Sign in to {signIn.account}
                  </button>
                {/if}
                {#if row.credentials?.apiKey === false}
                  <button
                    type="button"
                    class="iris-control px-2.5 py-1 text-xs"
                    title="Opens Providers & accounts, where API keys are entered"
                    onclick={() => onOpenSection?.('models-providers')}
                  >
                    Add {LIVE_ENGINE_VENDOR[engine]} API key
                  </button>
                {/if}
              </SettingRow>

              {#if signIn && row.auth}
                <SettingRow
                  label="Credential"
                  description="Automatic tries the {signIn.account} sign-in first, then the API key."
                >
                  <ChoiceGroup
                    label="{name} credential"
                    value={row.auth}
                    choices={(['auto', 'subscription', 'api_key', ...(row.auth === 'nous' ? (['nous'] as const) : [])] as const).map(
                      (value) => ({ value, label: AUTH_LABELS[value] }),
                    )}
                    onChange={(auth) => void change(signIn.authKey, auth)}
                  />
                </SettingRow>
              {/if}

              {#if engine === 'gemini-live' && geminiModels && geminiChoices.length > 1}
                <SettingRow
                  label="Model"
                  description="What Google offers this API key. Hermes default follows Hermes as it is updated; any other choice stays until you change it."
                  controlId="voice-model-{block}"
                >
                  <select
                    id="voice-model-{block}"
                    class="iris-control px-2.5 py-1.5 text-xs"
                    value={row.model === geminiModels.default ? '' : row.model}
                    onchange={(e) => void change('voice.gemini_live.model', e.currentTarget.value)}
                  >
                    {#each geminiChoices as choice (choice.value)}
                      <option value={choice.value}>{choice.label}</option>
                    {/each}
                  </select>
                </SettingRow>
              {/if}

              {#if voices.length > 0}
                <SettingRow
                  label="Voice"
                  description="The voice of the next call on {name}.{row.model ? ` Model: ${modelDisplayName(row.model)}.` : ''}"
                  controlId="voice-name-{block}"
                >
                  <select
                    id="voice-name-{block}"
                    class="iris-control px-2.5 py-1.5 text-xs"
                    value={row.voice}
                    onchange={(e) =>
                      e.currentTarget.value && void change(`voice.${block}.voice`, e.currentTarget.value)}
                  >
                    {#if !row.voice}
                      <option value="">Default</option>
                    {/if}
                    {#each voiceList(voices, row.voice) as voice (voice)}
                      <option value={voice} selected={row.voice === voice}>{voice}</option>
                    {/each}
                  </select>
                  {@render previewButton(engine, row.voice)}
                </SettingRow>
              {/if}
            </SettingGroup>
            <VoiceModelNote hostId={agent.hostId} {engine} />

            {#if previewError?.engine === engine}
              <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert" data-voice-preview-error>
                Preview failed: {previewError.message}
              </p>
            {/if}
          </div>
        {/key}
      </div>
    {/if}

    {#if previewError && previewError.engine !== shown?.engine}
      <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert" data-voice-preview-error>
        Preview failed: {previewError.message}
      </p>
    {/if}
  </div>
{/if}

{#if saveError}
  <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}

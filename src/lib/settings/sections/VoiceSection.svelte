<script lang="ts">
  import { agentColorStyle } from '../../agentColor';
  import { onDestroy } from 'svelte';
  import type { AgentConfig, HostConfig } from '../../types';
  import { CALL_ENGINES, engineChoices, type CallEngine } from '../../voice/engines';
  import { playVoicePreview, type VoicePreview } from '../../voice/preview';
  import { modelDisplayName, modelTooltip } from '../../modelDisplay';
  import {
    fetchVoiceLiveStatus,
    isLiveEngineMode,
    LIVE_ENGINE_MODES,
    LIVE_ENGINE_SIGN_IN,
    LIVE_ENGINE_VENDOR,
    voiceLive,
    type LiveAuthMode,
    type LiveEngineMode,
    type VoiceChatMode,
    type VoiceLiveStatus,
  } from '../../voice/types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';

  /**
   * Settings → Voice: per agent (the pills on top), the engine and voice its calls use by default,
   * then one engine at a time (the tabs): its readiness and credentials, its credential preference
   * and its voice, with a short preview of that voice. The choices are keys of the Hermes
   * profile's own `voice` configuration, written through the gateway and read back from its
   * status; Iris keeps no copy.
   */
  interface Props {
    config: { hosts: HostConfig[]; agents: AgentConfig[] };
    onOpenSection?: (id: string) => void;
  }

  let { config, onOpenSection }: Props = $props();

  /** ChatGPT sign-in uses Codex's voice catalog (`gpt-live-1.1-codex`); API keys use OpenAI's Live catalog. */
  const GPT_LIVE_CHATGPT_VOICES = ['sol', 'arbor', 'breeze', 'cove', 'ember', 'juniper', 'maple', 'spruce', 'vale'] as const;

  /** What Iris knows about each engine Hermes has: its name, the profile's block that holds its
   *  settings, the voices to offer (none: the voice is shown, not chosen) and what to say of it. */
  const ENGINES: Record<LiveEngineMode, { name: string; block: string; voices: readonly string[]; note: string }> = {
    'gpt-live': {
      name: 'GPT-Live',
      block: 'gpt_live',
      voices: ['marin', 'cedar', 'quartz', 'ripple', 'vesper', 'willow', 'stone', 'gleam', 'bossa', 'tempo', 'beacon', 'delta', 'cinder'],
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

  let agentId = $state('');
  let status = $state<VoiceLiveStatus | null>(null);
  let loading = $state(false);
  let saving = $state(false);
  let saveError = $state<string | null>(null);
  /** The engine tab being looked at; null: the default engine's. Looking never changes the default. */
  let viewedEngine = $state<LiveEngineMode | null>(null);
  let requestSeq = 0;

  const agent = $derived(config.agents.find((a) => a.id === agentId) ?? config.agents[0] ?? null);

  // ── Preview ────────────────────────────────────────────────────────────────
  /** The sample playing or connecting now (one at a time); `handle` is not state. */
  let preview = $state<{ engine: CallEngine; voice: string; phase: 'loading' | 'playing' } | null>(null);
  let previewError = $state<{ engine: CallEngine; message: string } | null>(null);
  let previewHandle: VoicePreview | null = null;

  function stopPreview() {
    previewHandle?.stop();
    previewHandle = null;
    preview = null;
  }

  /** Play `voice` on `engine`; the same button stops a sample that is still playing. */
  function togglePreview(engine: CallEngine, voice: string) {
    const again = preview?.engine === engine && preview.voice === voice;
    stopPreview();
    previewError = null;
    if (again || !agent) return;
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

  // Closing Settings (or leaving this page) ends a sample.
  onDestroy(stopPreview);

  // ── Status ─────────────────────────────────────────────────────────────────
  async function load(target: string) {
    const seq = ++requestSeq;
    loading = true;
    const answer = await fetchVoiceLiveStatus(target);
    if (seq !== requestSeq) return;
    status = answer;
    loading = false;
  }

  // One status request when the page is shown, and one per agent chosen after that.
  $effect(() => {
    if (!agent) return;
    stopPreview();
    status = null;
    saveError = null;
    previewError = null;
    viewedEngine = null;
    void load(agent.id);
  });

  /** Store one `voice` key of the agent's profile, then show what the gateway says now. */
  async function change(target: string, key: string, value: string) {
    stopPreview();
    saving = true;
    saveError = null;
    try {
      await voiceLive(target, 'configure', { key, value });
    } catch (err) {
      saveError = `Could not save: ${err instanceof Error ? err.message : String(err)}`;
    }
    // Read again either way: a lost reply does not say whether the gateway stored the change.
    const seq = ++requestSeq;
    const answer = await fetchVoiceLiveStatus(target);
    saving = false;
    if (seq !== requestSeq) return;
    status = answer;
    // The chat's microphone button reads the same status.
    window.dispatchEvent(new CustomEvent('iris-voice-settings-changed', { detail: { agentId: target, key, status: answer } }));
  }

  function engineVoices(engine: LiveEngineMode, model: string): readonly string[] {
    if (engine === 'gpt-live' && model === 'gpt-live-1.1-codex') return GPT_LIVE_CHATGPT_VOICES;
    return ENGINES[engine].voices;
  }

  /** The engines the gateway reports, in its own order of preference. */
  const rows = $derived(
    LIVE_ENGINE_MODES.flatMap((engine) => {
      const row = status?.engines[engine];
      return row
        ? [{ engine, row, ...ENGINES[engine], voices: engineVoices(engine, row.model), signIn: LIVE_ENGINE_SIGN_IN[engine] }]
        : [];
    }),
  );

  const choices = $derived(status ? engineChoices(status, null).choices : []);

  /** The engine the default resolves to: the one chosen, or the one Automatic picks; null: chained. */
  const defaultEngine = $derived<LiveEngineMode | null>(
    !status ? null : isLiveEngineMode(status.selected) ? status.selected : isLiveEngineMode(status.mode) ? status.mode : null,
  );
  const defaultRow = $derived(rows.find((r) => r.engine === defaultEngine) ?? null);
  const shown = $derived(rows.find((r) => r.engine === viewedEngine) ?? defaultRow ?? rows[0] ?? null);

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
    const { choices, chosen } = engineChoices(status, null);
    const inIris = chosen?.available
      ? `The next call in Iris runs on ${chosen.name}, on ${chosen.source ?? 'its credential'}.`
      : 'No engine Iris can call is ready, so the microphone button cannot start a call.';
    if (chosen?.available && chosen.engine === status.mode) return inIris;
    // What Hermes resolved is not what the microphone button starts: say why.
    const stored = choices.find((choice) => choice.engine === status?.mode);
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

  /** Why a preview cannot play on `engine` now; null when it can. */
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
    class="inline-flex items-center gap-1.5 px-2.5 py-1 text-[11px] disabled:cursor-not-allowed disabled:opacity-50 {mine ? 'iris-control-active' : 'iris-control'}"
    disabled={blocked !== null || (!voice && engine !== 'gpt-live')}
    aria-pressed={mine !== null}
    title={blocked ??
      (mine
        ? 'Stop the sample'
        : `Play a short sample of ${voice || 'the default voice'} on this engine's sign-in or API key. A sample is a few seconds of a real session.`)}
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

{#snippet voicePicker(engine: LiveEngineMode, voices: readonly string[], current: string, controlId: string)}
  <select
    id={controlId}
    class="iris-control px-2 py-1 text-xs"
    value={current}
    onchange={(e) => agent && e.currentTarget.value && change(agent.id, `voice.${ENGINES[engine].block}.voice`, e.currentTarget.value)}
  >
    {#if !current}
      <option value="">Default</option>
    {/if}
    {#each voiceList(voices, current) as voice (voice)}
      <option value={voice}>{voice}</option>
    {/each}
  </select>
  {@render previewButton(engine, current)}
{/snippet}

<p class="px-1 text-xs leading-relaxed iris-muted">
  A voice call runs on a voice engine of Hermes, with a sign-in or an API key held on the agent's
  host. The choices here are stored in the agent's Hermes profile, so every Hermes client uses
  them. Sign-ins and keys are entered under Models &amp; providers.
</p>

{#if !agent}
  <div class="iris-card px-4 py-3.5 text-xs iris-muted">
    No agents are configured yet. Add one under Agents &amp; projects.
  </div>
{:else}
  <div role="radiogroup" aria-label="Agent" class="flex flex-wrap gap-1.5" data-voice-agents>
    {#each config.agents as a (a.id)}
      {@const selected = a.id === agent.id}
      <button
        type="button"
        role="radio"
        aria-checked={selected}
        class="inline-flex items-center gap-1.5 px-3 py-1 text-xs {selected ? 'iris-pill-active font-medium' : 'iris-pill'}"
        disabled={saving}
        data-voice-agent-pill={a.id}
        title="{a.name} on {config.hosts.find((h) => h.id === a.hostId)?.name ?? a.hostId}"
        onclick={() => (agentId = a.id)}
      >
        <span class="iris-agent-dot h-2 w-2 shrink-0 rounded-full" style={agentColorStyle(a.color)} aria-hidden="true"></span>
        {a.name}
        <span class="iris-muted font-normal">· {config.hosts.find((h) => h.id === a.hostId)?.name ?? a.hostId}</span>
      </button>
    {/each}
  </div>

  {#if !status}
    <div class="iris-card px-4 py-3.5 text-xs iris-muted" data-voice-empty>
      {#if loading}
        Asking the gateway…
      {:else}
        The gateway of {agent.name} offers no live voice. Voice calls need a gateway on this
        computer that Iris reaches over its session connection, and a Hermes version that has
        live voice.
      {/if}
    </div>
  {:else}
    <div class="space-y-6" inert={saving} data-voice-agent={agent.id}>
      <SettingGroup title="Active default" data-voice-default>
        <div class="px-4 py-3.5">
          <p class="text-xs leading-relaxed iris-muted" data-voice-next-call>{nextCall}</p>
          <div class="mt-3 flex flex-wrap items-center gap-x-4 gap-y-2">
            <span class="w-14 shrink-0 text-xs iris-muted">Engine</span>
            <ChoiceGroup
              label="Default voice engine"
              value={status.selected}
              choices={engineOptions}
              onChange={(mode) => {
                viewedEngine = isLiveEngineMode(mode) ? mode : null;
                if (agent) void change(agent.id, 'voice.voice_chat_mode', mode);
              }}
            />
          </div>
          {#if defaultRow && defaultRow.voices.length > 0}
            <div class="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-2" data-voice-default-voice={defaultRow.engine}>
              <label for="voice-default-name" class="w-14 shrink-0 text-xs iris-muted">Voice</label>
              <div class="flex flex-wrap items-center gap-1.5">
                {@render voicePicker(defaultRow.engine, defaultRow.voices, defaultRow.row.voice, 'voice-default-name')}
                <span class="text-xs iris-muted">
                  {defaultRow.name}{status.selected === 'auto' ? ' (chosen by Automatic)' : ''}
                </span>
              </div>
            </div>
          {:else if defaultRow}
            <p class="mt-2 text-xs iris-muted">
              {defaultRow.name} voice: {defaultRow.row.voice || 'not reported'}.
            </p>
          {/if}
        </div>
      </SettingGroup>

      {#if rows.length > 0 && shown}
        <div class="space-y-2.5">
          <!-- svelte-ignore a11y_interactive_supports_focus -->
          <div role="tablist" aria-label="Voice engines" aria-orientation="horizontal" class="flex flex-wrap gap-1" onkeydown={tabKeydown}>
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
                  <span class="rounded px-1 text-[10px] iris-tint-info" data-voice-default-mark>Default</span>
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
                    class="rounded px-1.5 py-0.5 text-[11px] font-medium {row.available ? 'iris-tint-ok' : 'iris-tint-warn'}"
                    data-voice-engine={engine}
                  >
                    {row.available ? 'Ready' : 'Not ready'}
                  </span>
                  {#if row.model}
                    <span
                      class="max-w-[14rem] truncate rounded px-1.5 py-0.5 text-[11px] iris-tint-info"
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
                      title="Opens Models & providers, where the sign-in is started for this agent's host"
                      onclick={() => onOpenSection?.('models-providers')}
                    >
                      Sign in to {signIn.account}
                    </button>
                  {/if}
                  {#if row.credentials?.apiKey === false}
                    <button
                      type="button"
                      class="iris-control px-2.5 py-1 text-xs"
                      title="Opens Models & providers, where API keys are entered for this agent's host"
                      onclick={() => onOpenSection?.('models-providers')}
                    >
                      Add {LIVE_ENGINE_VENDOR[engine]} API key
                    </button>
                  {/if}
                </SettingRow>

                {#if signIn && row.auth}
                  <SettingRow
                    label="Credential"
                    description="Automatic tries the {signIn.account} sign-in first and moves to the API key when the plan refuses the call or its allowance is used up."
                  >
                    <ChoiceGroup
                      label="{name} credential"
                      value={row.auth}
                      choices={(['auto', 'subscription', 'api_key', ...(row.auth === 'nous' ? (['nous'] as const) : [])] as const).map(
                        (value) => ({ value, label: AUTH_LABELS[value] }),
                      )}
                      onChange={(auth) => agent && change(agent.id, signIn.authKey, auth)}
                    />
                  </SettingRow>
                {/if}

                {#if voices.length > 0}
                  <SettingRow
                    label="Voice"
                    description="The voice of the next call on {name}.{row.model ? ` Model: ${modelDisplayName(row.model)}.` : ''} Preview plays a short sample on this engine's sign-in or API key."
                    controlId="voice-name-{block}"
                  >
                    {@render voicePicker(engine, voices, row.voice, `voice-name-${block}`)}
                  </SettingRow>
                {/if}
              </SettingGroup>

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
{/if}

{#if saveError}
  <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}

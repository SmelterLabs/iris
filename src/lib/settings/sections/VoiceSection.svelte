<script lang="ts">
  import type { AgentConfig, HostConfig } from '../../types';
  import { CALL_ENGINES, engineChoices } from '../../voice/engines';
  import {
    fetchVoiceLiveStatus,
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
  import SettingRow from '../SettingRow.svelte';

  /**
   * Settings → Voice: per agent, the live voice engines its host can run and on which
   * credential, and the engine, voice and credential preference a call uses. The choices are
   * keys of the Hermes profile's own `voice` configuration, written through the gateway and
   * read back from its status; Iris keeps no copy.
   */
  interface Props {
    config: { hosts: HostConfig[]; agents: AgentConfig[] };
    onOpenSection?: (id: string) => void;
  }

  let { config, onOpenSection }: Props = $props();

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
  let requestSeq = 0;

  const agent = $derived(config.agents.find((a) => a.id === agentId) ?? config.agents[0] ?? null);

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
    status = null;
    saveError = null;
    void load(agent.id);
  });

  /** Store one `voice` key of the agent's profile, then show what the gateway says now. */
  async function change(target: string, key: string, value: string) {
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

  /** The engines the gateway reports, in its own order of preference. */
  const rows = $derived(
    LIVE_ENGINE_MODES.flatMap((engine) => {
      const row = status?.engines[engine];
      return row ? [{ engine, row, ...ENGINES[engine], signIn: LIVE_ENGINE_SIGN_IN[engine] }] : [];
    }),
  );

  const engineOptions = $derived<Array<{ value: VoiceChatMode; label: string; title?: string }>>([
    { value: 'auto', label: 'Automatic', title: 'The first engine that has a credential' },
    ...rows.map(({ engine, name, row }) => ({ value: engine, label: name, title: row.reason ?? undefined })),
    { value: 'chained', label: 'Chained', title: 'No live engine: other Hermes clients use speech-to-text and text-to-speech' },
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
        ? 'Hermes resolves this choice to no live engine; other Hermes clients then use speech-to-text and text-to-speech.'
        : !stored
          ? `Iris cannot place a call on ${ENGINES[status.mode].name} yet.`
          : stored.webviewLimit
            ? `${stored.reason}.`
            : `${stored.name} is not ready.`;
    return `${resolved} ${inIris}`;
  });
</script>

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
  {#if config.agents.length > 1}
    <SettingRow
      label="Agent"
      description="Each agent is a Hermes profile with its own voice settings and credentials."
      controlId="voice-agent"
    >
      <select
        id="voice-agent"
        class="iris-control px-2 py-1 text-xs"
        value={agent.id}
        disabled={saving}
        onchange={(e) => (agentId = e.currentTarget.value)}
      >
        {#each config.agents as a (a.id)}
          <option value={a.id}>
            {a.name} · {config.hosts.find((h) => h.id === a.hostId)?.name ?? a.hostId}
          </option>
        {/each}
      </select>
    </SettingRow>
  {/if}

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
    <div class="space-y-3" inert={saving} data-voice-agent={agent.id}>
      <SettingRow label="Engine" description={nextCall}>
        <ChoiceGroup
          label="Voice engine"
          value={status.selected}
          choices={engineOptions}
          onChange={(mode) => change(agent.id, 'voice.voice_chat_mode', mode)}
        />
      </SettingRow>

      {#each rows as { engine, row, name, block, voices, note, signIn } (engine)}
        <SettingRow
          label={name}
          description="{row.available
            ? `Ready on ${row.source ?? 'its credential'}.`
            : `Not ready: ${row.reason ?? 'the gateway gave no reason'}.`}{row.credentials
            ? ` ${signIn ? `${signIn.account} sign-in ${row.credentials.subscription ? 'held' : 'not held'}, ` : ''}API key ${row.credentials.apiKey ? 'held' : 'not held'}.`
            : ''}{voices.length === 0
            ? ` Model: ${row.model || 'not reported'}, voice: ${row.voice || 'not reported'}.`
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
          {#if signIn && row.credentials?.subscription === false}
            <button
              type="button"
              class="iris-control px-2.5 py-1 text-[11px]"
              title="Opens Models & providers, where the sign-in is started for this agent's host"
              onclick={() => onOpenSection?.('models-providers')}
            >
              Sign in to {signIn.account}
            </button>
          {/if}
          {#if row.credentials?.apiKey === false}
            <button
              type="button"
              class="iris-control px-2.5 py-1 text-[11px]"
              title="Opens Models & providers, where API keys are entered for this agent's host"
              onclick={() => onOpenSection?.('models-providers')}
            >
              Add {LIVE_ENGINE_VENDOR[engine]} API key
            </button>
          {/if}
        </SettingRow>

        {#if voices.length > 0}
          <SettingRow
            label="{name} voice"
            description="The voice of the next call on this engine. Model: {row.model || 'not reported'}."
            controlId="voice-name-{engine}"
          >
            <select
              id="voice-name-{engine}"
              class="iris-control px-2 py-1 text-xs"
              value={row.voice}
              onchange={(e) => change(agent.id, `voice.${block}.voice`, e.currentTarget.value)}
            >
              {#each voices.includes(row.voice) || !row.voice ? voices : [row.voice, ...voices] as voice (voice)}
                <option value={voice}>{voice}</option>
              {/each}
            </select>
          </SettingRow>
        {/if}

        {#if signIn && row.auth}
          <SettingRow
            label="{name} credential"
            description="Automatic tries the {signIn.account} sign-in first and moves to the API key when the plan refuses the call or its allowance is used up."
          >
            <ChoiceGroup
              label="{name} credential"
              value={row.auth}
              choices={(['auto', 'subscription', 'api_key', ...(row.auth === 'nous' ? (['nous'] as const) : [])] as const).map(
                (value) => ({ value, label: AUTH_LABELS[value] }),
              )}
              onChange={(auth) => change(agent.id, signIn.authKey, auth)}
            />
          </SettingRow>
        {/if}
      {/each}
    </div>
  {/if}
{/if}

{#if saveError}
  <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{saveError}</p>
{/if}

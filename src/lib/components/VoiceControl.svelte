<script lang="ts">
  /**
   * The composer's voice button. Idle, it starts a live voice call in this chat; during a call it
   * becomes the call's state, a mute switch and a hang-up button. A click calls on the engine set
   * in the agent's Voice settings; a right-click lists every engine, for one call on another.
   */
  import { menuTarget, type MenuItem } from '../contextMenu.svelte';
  import type { VoiceCall, VoiceCallStatus } from '../voice/call.svelte';
  import type { CallEngine, EngineChoice } from '../voice/engines';
  import { modelDisplayName, modelTooltip } from '../modelDisplay';

  interface Props {
    call: VoiceCall;
    /** The engines the host's Hermes reports, and the one the next call uses. */
    engines: { choices: EngineChoice[]; chosen: EngineChoice | null };
    onStart: (engine: CallEngine) => void;
  }

  let { call, engines, onStart }: Props = $props();

  const LABEL: Record<VoiceCallStatus, string> = {
    idle: '',
    connecting: 'Connecting…',
    listening: 'Listening',
    speaking: 'Speaking',
    working: 'Hermes is working',
    'needs-you': 'Hermes needs you',
  };

  const label = $derived(call.muted && call.status !== 'connecting' ? 'Muted' : LABEL[call.status]);
  const ready = $derived(engines.choices.filter((choice) => choice.available));
  const unavailable = $derived(
    ready.length > 0
      ? null
      : engines.choices.length > 0
        ? engines.choices
            .map((choice) =>
              choice.webviewLimit
                ? `${choice.reason}.`
                : `${choice.name} is not set up on this host: ${choice.reason ?? 'update Hermes to use it'}.`,
            )
            .join(' ')
        : 'No voice engine that Iris can use is set up on this host: update Hermes to use one.',
  );

  /** The engine, its model and the credential a call runs on, in the host's own words. */
  function paidBy(choice: EngineChoice | null | undefined): string {
    const name = !choice
      ? call.engineName
      : choice.model
        ? `${choice.name} (${modelDisplayName(choice.model)})`
        : choice.name;
    if (!choice?.source) return name;
    const plan = choice.engine === 'grok-live' && choice.onPlan ? ", using your plan's allowance" : '';
    return `${name} on your ${choice.source}${plan}`;
  }

  const current = $derived(engines.choices.find((choice) => choice.engine === call.engine));
  const inUse = $derived(paidBy(current));

  function engineMenu(): MenuItem[] {
    return engines.choices.map((choice) => {
      // Short enough to be read whole in most menus; the row's title gives it all, or the full reason.
      const label = choice.webviewLimit
        ? `${choice.name} · needs WebRTC`
        : [
            choice.name,
            choice.available && choice.model ? modelDisplayName(choice.model) : null,
            choice.available ? choice.source : (choice.reason ?? 'not set up on this host'),
          ]
            .filter(Boolean)
            .join(' · ');
      return {
        id: choice.engine,
        label,
        icon: choice === engines.chosen ? 'check' : undefined,
        disabled: !choice.available,
        title: choice.reason ?? (choice.available ? label : undefined),
        run: () => onStart(choice.engine),
      };
    });
  }

  function handleStart() {
    if (engines.chosen) onStart(engines.chosen.engine);
  }
</script>

{#if call.active}
  <div
    class="flex shrink-0 items-center gap-1.5 compact:min-w-0 compact:flex-1 compact:shrink"
    role="group"
    aria-label="Voice call"
    title={inUse}
    data-voice-call={call.status}
  >
    <span
      class="inline-flex items-center gap-1.5 whitespace-nowrap text-scaled-[11px] compact:mr-auto compact:min-w-0 compact:overflow-hidden {call.status === 'needs-you'
        ? 'iris-accent-ink'
        : 'iris-dim'}"
      role="status"
    >
      <span
        class="h-1.5 w-1.5 shrink-0 rounded-full bg-current {call.status === 'listening' && !call.muted
          ? 'animate-pulse'
          : ''}"
        data-step-motion
        aria-hidden="true"
      ></span>
      <span class="compact:min-w-0 compact:truncate">{label}</span>
      {#if current?.model}
        <!-- Visible, not only in the tooltip: touch screens never show one. -->
        <span class="-ml-1 max-w-[8rem] truncate compact:min-w-0 compact:shrink-[1000]" title={modelTooltip(current.model)} data-voice-model
          >· {modelDisplayName(current.model)}</span
        >
      {/if}
    </span>
    <button
      type="button"
      class="px-2 py-1 text-xs {call.muted
        ? 'iris-pill-active'
        : 'iris-pill'}"
      aria-pressed={call.muted}
      title={call.muted ? 'Turn the microphone back on' : 'Mute the microphone (nothing is sent while muted)'}
      onclick={() => call.toggleMute()}
    >
      {call.muted ? 'Unmute' : 'Mute'}
    </button>
    <button
      type="button"
      class="iris-btn-danger px-3 py-1 text-xs font-medium"
      title="End the voice call (a running turn keeps going in the chat)"
      onclick={() => call.end()}
      data-voice-end
    >
      End call
    </button>
  </div>
{:else}
  <button
    type="button"
    class="iris-pill inline-flex h-6 w-6 shrink-0 items-center justify-center disabled:opacity-40 compact:h-11 compact:w-11"
    disabled={unavailable !== null}
    aria-label="Start a voice call"
    title={unavailable ??
      `Talk to this chat with ${paidBy(engines.chosen)}${ready.length > 1 ? '. Right-click for other engines' : ''}`}
    onclick={handleStart}
    use:menuTarget={{ label: 'Voice engine', exclusive: true, items: engineMenu }}
    data-voice-start
  >
    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 compact:h-5 compact:w-5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
      <path d="M2 7v2M5 4.75v6.5M8 2v12M11 4.75v6.5M14 7v2" />
    </svg>
  </button>
{/if}

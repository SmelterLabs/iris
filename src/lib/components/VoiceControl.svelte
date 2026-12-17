<script lang="ts">
  /**
   * The composer's voice button. Idle, it starts a live voice call in this chat; during a call it
   * becomes the call's state, a mute switch and a hang-up button.
   */
  import type { VoiceCall, VoiceCallStatus } from '../voice/call.svelte';

  interface Props {
    call: VoiceCall;
    /** Why a call cannot start here (no credential on the host); null when it can. */
    unavailable?: string | null;
    /** The credential the host's Hermes runs a call on, in its own words; null when unknown. */
    credential?: string | null;
    onStart: () => void;
  }

  let { call, unavailable = null, credential = null, onStart }: Props = $props();

  const LABEL: Record<VoiceCallStatus, string> = {
    idle: '',
    connecting: 'Connecting…',
    listening: 'Listening',
    speaking: 'Speaking',
    working: 'Hermes is working',
    'needs-you': 'Hermes needs you',
  };

  const label = $derived(call.muted && call.status !== 'connecting' ? 'Muted' : LABEL[call.status]);
  const paidBy = $derived(credential ? `${call.engineName} on your ${credential}` : call.engineName);
</script>

{#if call.active}
  <div
    class="flex shrink-0 items-center gap-1.5 compact:gap-2.5"
    role="group"
    aria-label="Voice call"
    title={paidBy}
    data-voice-call={call.status}
  >
    <span
      class="inline-flex items-center gap-1.5 whitespace-nowrap text-scaled-[11px] {call.status === 'needs-you'
        ? 'iris-accent-ink'
        : 'iris-dim'}"
      role="status"
    >
      <span
        class="h-1.5 w-1.5 rounded-full bg-current {call.status === 'listening' && !call.muted
          ? 'animate-pulse'
          : ''}"
        aria-hidden="true"
      ></span>
      {label}
    </span>
    <button
      type="button"
      class="px-2 py-1 text-xs compact:px-3 compact:py-2.5 compact:text-sm {call.muted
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
      class="iris-btn-danger px-3 py-1 text-xs font-medium compact:px-4 compact:py-2.5 compact:text-sm"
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
    class="iris-pill inline-flex h-6 w-6 shrink-0 items-center justify-center disabled:opacity-40 compact:h-10 compact:w-10"
    disabled={unavailable !== null}
    aria-label="Start a voice call"
    title={unavailable ?? `Talk to this chat with ${paidBy}`}
    onclick={onStart}
    data-voice-start
  >
    <svg viewBox="0 0 16 16" class="h-3.5 w-3.5 compact:h-5 compact:w-5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" aria-hidden="true">
      <rect x="5.75" y="1.75" width="4.5" height="8" rx="2.25" />
      <path d="M3.5 7.5a4.5 4.5 0 0 0 9 0M8 12v2.25" />
    </svg>
  </button>
{/if}

<script lang="ts">
  /**
   * The line above the composer bar during a voice call: what the voice service heard the user
   * say, or the voice's own line. It also carries why the last call ended or could not start.
   */
  import type { VoiceCall } from '../voice/call.svelte';

  let { call }: { call: VoiceCall } = $props();

  const caption = $derived(
    call.said.trim()
      ? { who: call.engineName, text: call.said.trim() }
      : call.heard.trim()
        ? { who: 'You', text: call.heard.trim() }
        : null,
  );
</script>

{#if call.notice}
  <p
    class="px-2 pt-1 text-scaled-[11px] {call.notice.kind === 'error' ? 'iris-activity-error-text' : 'iris-dim'}"
    role={call.notice.kind === 'error' ? 'alert' : 'status'}
    data-voice-notice
  >
    {call.notice.text}
    <button type="button" class="iris-btn-quiet ml-1 px-1 text-scaled-[11px]" onclick={() => (call.notice = null)}>
      Dismiss
    </button>
  </p>
{/if}
{#if call.active && caption}
  <p class="truncate px-2 pt-1 text-scaled-[11px] iris-dim" aria-live="off" data-voice-caption>
    <span class="font-medium">{caption.who}:</span>
    {caption.text}
  </p>
{/if}

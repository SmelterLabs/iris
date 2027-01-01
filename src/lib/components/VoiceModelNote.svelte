<script lang="ts">
  /** "GPT Live now uses 1.2": shown once, until it is dismissed or a call starts on the engine. */
  import { voiceModelNews } from '../voice/modelNews.svelte';
  import type { LiveEngineMode } from '../voice/types';

  let { hostId, engine }: { hostId: string; engine: LiveEngineMode | undefined } = $props();

  const note = $derived(voiceModelNews.note(hostId, engine));
</script>

{#if note && engine}
  <p class="px-2 pt-1 text-scaled-[11px] iris-dim" role="status" data-voice-model-note={engine}>
    {note}
    <button
      type="button"
      class="iris-btn-quiet ml-1 px-1 text-scaled-[11px]"
      onclick={() => voiceModelNews.dismiss(hostId, engine)}
    >
      Dismiss
    </button>
  </p>
{/if}

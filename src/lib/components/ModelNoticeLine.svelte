<script lang="ts">
  import { sameModelId, type ModelNotice } from '../agentSettings';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * One quiet line above the composer saying that a session is not on the model the user
   * set up: a saved default the host does not offer, a turn another model answered, or a
   * failed turn with a fallback to switch to. Models are named through `ModelLabel`.
   */
  interface Props {
    notice: ModelNotice;
    /** True while the offered switch is being applied. */
    switching?: boolean;
    onSwitch?: (() => void) | null;
    onDismiss?: (() => void) | null;
  }

  let { notice, switching = false, onSwitch = null, onDismiss = null }: Props = $props();

  // The same model through two providers reads the same, so the provider is added to both.
  const other = $derived(notice.kind === 'fallback-answered' ? notice.served : notice.kind === 'turn-failed' ? notice.fallback : null);
  const requested = $derived(notice.kind === 'default-skipped' ? null : notice.requested);
  const byProvider = $derived(Boolean(requested && other && sameModelId(requested.model, other.model)));
  const tagOf = (m: { provider?: string | null }) => (byProvider ? (m.provider ?? null) : null);
</script>

<div
  class="iris-card-subtle mb-2 flex flex-wrap items-center gap-x-1.5 gap-y-1 px-3 py-1.5 text-scaled-[11px] iris-muted"
  role="note"
  data-model-notice={notice.kind}
>
  {#if notice.kind === 'default-skipped'}
    <ModelLabel model={notice.skipped.model} provider={notice.skipped.provider} size="dense" class="iris-ink" />
    <span>is not offered by this host, so this session starts on</span>
    {#if notice.used}
      <ModelLabel model={notice.used.model} provider={notice.used.provider} size="dense" class="iris-ink" />
    {:else}
      <span>the agent's own default</span>
    {/if}
    <span>instead.</span>
  {:else if notice.kind === 'fallback-answered'}
    <ModelLabel model={notice.requested.model} provider={notice.requested.provider} tag={tagOf(notice.requested)} size="dense" class="iris-ink" />
    <span>could not answer the last turn.</span>
    <ModelLabel model={notice.served.model} provider={notice.served.provider} tag={tagOf(notice.served)} size="dense" class="iris-ink" />
    <span>{notice.isFallback ? '(the fallback model) answered instead.' : 'answered instead.'}</span>
  {:else}
    {#if notice.requested}
      <ModelLabel model={notice.requested.model} provider={notice.requested.provider} tag={tagOf(notice.requested)} size="dense" class="iris-ink" />
      <span>could not answer the last turn. Nothing was sent again. The fallback model is</span>
    {:else}
      <span>The session's model could not answer the last turn. Nothing was sent again. The fallback model is</span>
    {/if}
    <ModelLabel model={notice.fallback.model} provider={notice.fallback.provider} tag={tagOf(notice.fallback)} size="dense" class="iris-ink" />
    {#if onSwitch}
      <button
        type="button"
        class="iris-control px-2 py-0.5 text-scaled-[11px] disabled:opacity-50"
        disabled={switching}
        onclick={onSwitch}
      >
        {switching ? 'Switching…' : 'Switch this session to it'}
      </button>
    {/if}
  {/if}
  {#if onDismiss}
    <button
      type="button"
      class="iris-wash-hover ml-auto rounded px-1.5"
      aria-label="Dismiss this note"
      onclick={onDismiss}
    >
      ×
    </button>
  {/if}
</div>

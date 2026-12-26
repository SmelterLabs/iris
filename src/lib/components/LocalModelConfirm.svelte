<script lang="ts">
  import { localModelConfirmText, type LocalModelEntry, type LocalModelPlan } from '../localModels';
  import ModelLabel from './ModelLabel.svelte';

  /**
   * The confirmation step of a local model load, swap or unload. Every surface that can start
   * one renders this component, so the question, the warnings and the buttons read the same.
   */
  interface Props {
    entry: LocalModelEntry;
    plan: LocalModelPlan;
    /** The model of the chat the action was started from; omitted where no chat is involved. */
    chat?: { model: string | null; provider: string | null };
    /** The Cancel button, for the owner to focus: Cancel is the default answer. */
    cancelButton?: HTMLButtonElement | null;
    class?: string;
    onCancel: () => void;
    onConfirm: () => void;
  }
  let { entry, plan, chat, cancelButton = $bindable(null), class: klass = '', onCancel, onConfirm }: Props = $props();
  const text = $derived(localModelConfirmText(plan));
</script>

<section data-local-model-confirm aria-label="Confirm local model action" class="space-y-2 text-xs {klass}">
  <p class="font-medium iris-ink">{text.title}</p>
  {#if chat}
    <div class="flex flex-wrap items-center gap-1 iris-muted">Current chat model:
      {#if chat.model}<ModelLabel model={chat.model} provider={chat.provider} size="dense" />{:else}Agent default{/if}
    </div>
  {/if}
  <div class="flex flex-wrap items-center gap-1 iris-muted">Running in GPU group:
    {#if plan.currentModel}<ModelLabel model={plan.currentModel} size="dense" />{:else}None{/if}
  </div>
  <div class="flex flex-wrap items-center gap-1 iris-ink">{text.verb}
    <ModelLabel model={plan.requestedModel} provider={entry.binding.endpointId} size="dense" />
  </div>
  {#if text.conflict}
    <p class="iris-tint-err rounded-lg p-2">{text.conflict}</p>
  {/if}
  {#if text.activeTurns}
    <p class="iris-tint-warn rounded-lg p-2" data-testid="local-model-active-turns">{text.activeTurns}</p>
  {/if}
  <div class="flex flex-wrap gap-2">
    <button bind:this={cancelButton} type="button" class="iris-control px-3 py-1.5" onclick={onCancel}>Cancel</button>
    <button type="button" class="iris-control px-3 py-1.5" onclick={onConfirm}>{text.confirm}</button>
  </div>
</section>

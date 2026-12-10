<script lang="ts">
  import { describeModel, modelTooltip } from '../modelDisplay';
  import LabIcon from './LabIcon.svelte';

  /**
   * How every model is shown in Iris: its logo in colour, then the readable name. The raw id is
   * the tooltip and is never visible text. Every place that displays a model renders this
   * component, so no surface formats a model id itself.
   *
   * The text size and colour come from where the label is placed. `size` only sets the
   * spacing and icon scale: `dense` for tight rows (the sidebar, the composer bar),
   * `normal` elsewhere.
   */
  interface Props {
    /** The raw model id. */
    model: string;
    /** Provider slug the model is offered through, when known. */
    provider?: string | null;
    /** Provider name for the tooltip, when known. */
    providerName?: string | null;
    /** A name supplied by the gateway for this model, when it supplies one. */
    displayName?: string | null;
    size?: 'dense' | 'normal';
    /**
     * Disambiguator from `labelModels`, for a list where two models would read the same.
     * The list owner computes it; a single label has none.
     */
    tag?: string | null;
    class?: string;
  }

  let {
    model,
    provider = null,
    providerName = null,
    displayName = null,
    size = 'normal',
    tag = null,
    class: klass = '',
  }: Props = $props();

  const display = $derived(describeModel(model, { provider, displayName }));
</script>

<span
  class="iris-model-label iris-model-label-{size} {klass}"
  title={modelTooltip(model, providerName)}
  data-model-id={model}
>
  <LabIcon icon={display.icon} label={display.labName} />
  <span class="iris-model-label-name">{display.name}</span>
  {#if tag}
    <span class="iris-model-label-tag">{tag}</span>
  {/if}
</span>

<style>
  .iris-model-label {
    display: inline-flex;
    min-width: 0;
    max-width: 100%;
    align-items: center;
    gap: 0.4em;
    vertical-align: bottom;
  }
  .iris-model-label-dense {
    gap: 0.3em;
  }
  .iris-model-label-name {
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .iris-model-label-tag {
    min-width: 0;
    flex-shrink: 1000;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-size: 0.86em;
    opacity: 0.62;
  }
  .iris-model-label :global(.iris-lab-icon) {
    vertical-align: baseline;
  }
  .iris-model-label-dense :global(.iris-lab-icon) {
    width: max(1.05em, 12px);
    height: max(1.05em, 12px);
  }
</style>

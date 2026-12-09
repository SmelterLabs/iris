<script lang="ts">
  import {
    TEXT_ZOOM_DEFAULT,
    TEXT_ZOOM_MAX,
    TEXT_ZOOM_MIN,
    formatTextZoom,
    stepTextZoom,
  } from '../textZoom';

  /** Stepper for one region's text size: smaller, the current percentage, larger, reset. */
  interface Props {
    /** Names the region for screen readers, e.g. "Chat text size". */
    label: string;
    value: number;
    onChange: (percent: number) => void;
  }

  let { label, value, onChange }: Props = $props();
</script>

<div role="group" aria-label={label} class="flex items-center gap-1.5">
  <button
    type="button"
    class="iris-control grid size-7 place-items-center text-sm disabled:opacity-40"
    aria-label="Smaller"
    title="Smaller"
    disabled={value <= TEXT_ZOOM_MIN}
    onclick={() => onChange(stepTextZoom(value, -1))}
  >
    −
  </button>
  <output
    class="min-w-12 text-center font-mono text-xs tabular-nums iris-ink"
    aria-live="polite"
    aria-label="{label}: {formatTextZoom(value)}"
  >
    {formatTextZoom(value)}
  </output>
  <button
    type="button"
    class="iris-control grid size-7 place-items-center text-sm disabled:opacity-40"
    aria-label="Larger"
    title="Larger"
    disabled={value >= TEXT_ZOOM_MAX}
    onclick={() => onChange(stepTextZoom(value, 1))}
  >
    +
  </button>
  <button
    type="button"
    class="iris-control ml-1 px-2.5 py-1.5 text-xs disabled:opacity-40"
    disabled={value === TEXT_ZOOM_DEFAULT}
    title="Back to {formatTextZoom(TEXT_ZOOM_DEFAULT)}"
    onclick={() => onChange(TEXT_ZOOM_DEFAULT)}
  >
    Reset
  </button>
</div>

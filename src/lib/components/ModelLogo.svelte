<script lang="ts">
  import { isInkIcon } from '../labIcons';
  import { describeModel } from '../modelDisplay';
  import { modelTint, modelTintStyle } from '../modelTint';
  import LabIcon from './LabIcon.svelte';

  /**
   * The logo of a model drawn straight on its parent surface: no disc, plate or border
   * behind it. While `working`, a thin ring of light orbits the logo and a soft glow
   * breathes around it, both in the model's tint; when the work stops, so does the orbit.
   *
   * `size` is the logo's edge in CSS pixels: about 19 in a pill or a row, 16 in a compact
   * header. With `ring` (the default) the component keeps room for the halo around the
   * logo, so nothing moves when the work starts or stops. Without it the logo is part of a
   * line of text and never shows a halo: the wrapper is a plain inline box and the drawing
   * an inline image in it, with no flex or block box that a webview would put line breaks
   * around when the line is selected and copied.
   *
   * The motion is CSS only and stops under `prefers-reduced-motion`, where a still ring
   * and glow mark the working state instead.
   */
  interface Props {
    /** The raw model id. An empty or unknown id draws the neutral icon in the accent tint. */
    model: string | null | undefined;
    /** Provider slug the model is offered through, when known. */
    provider?: string | null;
    size?: number;
    working?: boolean;
    ring?: boolean;
    /** Name read by assistive technology; `null` (the default) reads the lab's name. */
    label?: string | null;
    /** The logo is decorative: the name is already written next to it. */
    decorative?: boolean;
    class?: string;
  }

  let {
    model,
    provider = null,
    size = 19,
    working = false,
    ring = true,
    label = null,
    decorative = false,
    class: klass = '',
  }: Props = $props();

  const display = $derived(describeModel(model?.trim() ?? '', { provider }));
  const tint = $derived(modelTint(model, { provider }));
  const orbiting = $derived(working && ring);
</script>

<span
  class="iris-model-logo {klass}"
  class:iris-model-logo-ring={ring}
  class:iris-model-logo-inline={!ring}
  class:iris-model-logo-working={orbiting}
  class:iris-model-logo-ink={isInkIcon(display.icon)}
  style="--model-logo-size:{size}px;{modelTintStyle(tint)}"
  data-model-logo={display.icon}
  data-model-tint={tint.id}
  data-working={orbiting ? 'true' : 'false'}
  data-step-motion
>
  <LabIcon icon={display.icon} label={decorative ? null : (label ?? display.labName)} />
</span>

<style>
  .iris-model-logo {
    position: relative;
    display: inline-flex;
    flex: none;
    align-items: center;
    justify-content: center;
    width: var(--model-logo-size);
    height: var(--model-logo-size);
    border-radius: 50%;
    /* The logo sits on whatever is behind it: never a disc of its own. */
    background: transparent;
    /* Keeps the glow behind the logo and in front of the parent's own background. */
    isolation: isolate;
    vertical-align: middle;
  }
  /* Room for the halo: 30px around a 19px logo, 25px around a 16px one. */
  .iris-model-logo-ring {
    width: calc(var(--model-logo-size) * 1.58);
    height: calc(var(--model-logo-size) * 1.58);
  }
  .iris-model-logo :global(.iris-lab-icon) {
    display: block;
    width: var(--model-logo-size);
    height: var(--model-logo-size);
    filter: drop-shadow(0 1px 4px var(--model-logo-shadow));
  }
  /* In a line of text: an inline box around an inline image, and nothing else. */
  .iris-model-logo-inline {
    display: inline;
    width: auto;
    height: auto;
    vertical-align: baseline;
  }
  .iris-model-logo-inline :global(.iris-lab-icon) {
    display: inline-block;
    vertical-align: middle;
  }
  /* A logo with no colour of its own takes the one its tint names for it. */
  .iris-model-logo-ink {
    color: var(--model-tint-mark);
  }

  /* The orbiting ring: a comet of light that fades in behind a bright head. */
  .iris-model-logo-working::before {
    content: '';
    position: absolute;
    inset: 0;
    border-radius: 50%;
    background: conic-gradient(
      from 0deg,
      transparent 0%,
      transparent 48%,
      var(--model-tint-halo) 88%,
      var(--model-halo-spark) 100%
    );
    -webkit-mask: radial-gradient(
      farthest-side,
      transparent calc(100% - 2.3px),
      #000 calc(100% - 1.4px)
    );
    mask: radial-gradient(farthest-side, transparent calc(100% - 2.3px), #000 calc(100% - 1.4px));
    animation: iris-model-logo-orbit 1.4s linear infinite;
    pointer-events: none;
  }
  /* The ambient glow behind the logo. */
  .iris-model-logo-working::after {
    content: '';
    position: absolute;
    inset: -3px;
    z-index: -1;
    border-radius: 50%;
    background: radial-gradient(circle, var(--model-tint-glow) 0%, transparent 72%);
    animation: iris-model-logo-breathe 2s ease-in-out infinite;
    pointer-events: none;
  }

  /* Only transform and opacity move, so neither is painted again for a step. */
  @keyframes iris-model-logo-orbit {
    to {
      transform: rotate(360deg);
    }
  }
  @keyframes iris-model-logo-breathe {
    0%,
    100% {
      opacity: 0.95;
      transform: scale(1);
    }
    50% {
      opacity: 0.45;
      transform: scale(0.92);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-model-logo-working::before,
    .iris-model-logo-working::after {
      animation: none;
    }
    .iris-model-logo-working::after {
      opacity: 0.7;
    }
  }
</style>

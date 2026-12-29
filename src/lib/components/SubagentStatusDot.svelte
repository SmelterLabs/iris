<script lang="ts">
  import type { CompareStatusTone } from '../subagentCompare';

  /**
   * The coloured dot of a worker's status: green for returned, red for failed or waiting
   * on an approval, amber for stopped, dim for queued, and the accent for working. A
   * working dot is orbited by a soft ring that pulses outwards; under
   * `prefers-reduced-motion` the ring stands still instead.
   *
   * The dot is decoration: the status is always written next to it, so it is hidden from
   * assistive technology and never the only sign of a status.
   */
  interface Props {
    tone: CompareStatusTone;
    /** The worker is working: the dot's ring pulses. */
    pulsing?: boolean;
    class?: string;
  }

  let { tone, pulsing = false, class: klass = '' }: Props = $props();
</script>

<span
  class="iris-worker-dot {klass}"
  class:iris-worker-dot-pulsing={pulsing}
  data-status-dot={tone}
  data-pulsing={pulsing ? 'true' : 'false'}
  data-step-motion
  aria-hidden="true"
></span>

<style>
  .iris-worker-dot {
    position: relative;
    display: inline-block;
    flex: none;
    width: 6px;
    height: 6px;
    border-radius: 50%;
    background: var(--dot-colour);
    vertical-align: middle;
    --dot-colour: var(--text-dim);
  }
  .iris-worker-dot[data-status-dot='ok'] {
    --dot-colour: var(--ok);
  }
  .iris-worker-dot[data-status-dot='err'] {
    --dot-colour: var(--err);
  }
  .iris-worker-dot[data-status-dot='warn'] {
    --dot-colour: var(--warn);
  }
  .iris-worker-dot[data-status-dot='accent'] {
    --dot-colour: var(--accent-hover);
  }

  /* The ring of a working dot. Only transform and opacity move. */
  .iris-worker-dot-pulsing::after {
    content: '';
    position: absolute;
    inset: -3px;
    border: 1.5px solid var(--dot-colour);
    border-radius: 50%;
    animation: iris-worker-dot-pulse 1.6s ease-out infinite;
    pointer-events: none;
  }

  @keyframes iris-worker-dot-pulse {
    0% {
      opacity: 0.85;
      transform: scale(0.55);
    }
    100% {
      opacity: 0;
      transform: scale(1.35);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-worker-dot-pulsing::after {
      animation: none;
      opacity: 0.55;
    }
  }
</style>

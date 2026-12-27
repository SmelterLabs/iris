<script lang="ts">
  import type { SessionSymbol } from '../sessionStatus';

  interface Props {
    symbol: SessionSymbol;
    /** The state in words; announced as the symbol's name. */
    label: string | null;
  }

  let { symbol, label }: Props = $props();

  // One hemisphere of the brain; the other is the same path mirrored.
  const HEMISPHERE =
    'M7.45 3.05C6.7 2.1 5.15 2.2 4.75 3.4C3.45 3.3 2.6 4.6 3.15 5.75C2.05 6.4 1.95 8 2.9 8.75C2.4 9.95 3.2 11.25 4.5 11.2C4.9 12.6 6.6 13.1 7.45 12.2Z';
  const FOLDS = 'M5.1 5.5C5.9 5.4 6.4 6 6.2 6.8M4.5 8.7C5.3 8.9 5.9 8.4 5.9 7.6M6.3 10.6C5.8 10.2 5.9 9.5 6.5 9.3';
</script>

<!--
  The status symbol of one session row: a fixed 16px slot, drawn on a 16-unit grid.
  The color belongs to the state alone. A read session keeps the slot empty so titles
  stay aligned. Every animation stops under prefers-reduced-motion; the shapes and
  colors alone still tell the states apart.
-->
{#if symbol === 'read'}
  <span class="slot" data-symbol="read"></span>
{:else}
  <span class="slot {symbol}" data-symbol={symbol} data-step-motion role="status" aria-label={label ?? undefined}>
    <svg viewBox="0 0 16 16" width="16" height="16" aria-hidden="true">
      {#if symbol === 'approval'}
        <rect
          x="3.6"
          y="3.6"
          width="8.8"
          height="8.8"
          rx="1.3"
          fill="currentColor"
          transform="rotate(45 8 8)"
        />
      {:else if symbol === 'failed'}
        <path
          d="M4.2 4.2l7.6 7.6M11.8 4.2l-7.6 7.6"
          fill="none"
          stroke="currentColor"
          stroke-width="2.2"
          stroke-linecap="round"
        />
      {:else if symbol === 'queued'}
        <circle
          class="ring"
          cx="8"
          cy="8"
          r="5.4"
          fill="none"
          stroke="currentColor"
          stroke-width="1.6"
          stroke-dasharray="2.8 2.85"
        />
      {:else if symbol === 'thinking'}
        <!-- The halves sit a quarter unit apart so the seam between them stays open at 16px. -->
        <g stroke="currentColor" stroke-width=".9" stroke-linejoin="round" stroke-linecap="round">
          <g transform="translate(-.25 0)">
            <path class="lobe" d={HEMISPHERE} fill="currentColor" />
            <path d={FOLDS} fill="none" />
          </g>
          <g transform="translate(16.25 0) scale(-1 1)">
            <path class="lobe lobe-late" d={HEMISPHERE} fill="currentColor" />
            <path d={FOLDS} fill="none" />
          </g>
        </g>
      {:else if symbol === 'tool'}
        <g class="crank" fill="none" stroke="currentColor" stroke-linecap="round">
          <path d="M8.9 7.1L3.6 12.4" stroke-width="2.8" />
          <circle
            cx="10.6"
            cy="5.4"
            r="2.7"
            stroke-width="2.2"
            stroke-dasharray="12.6 4.4"
            transform="rotate(-8 10.6 5.4)"
          />
        </g>
      {:else if symbol === 'writing'}
        <path
          class="scribble"
          d="M2.6 13.6h10.4"
          fill="none"
          stroke="currentColor"
          stroke-width="1.5"
          stroke-linecap="round"
          opacity="0.7"
        />
        <g class="pencil">
          <g transform="translate(-2.4 -.6) rotate(40 8 8)" fill="currentColor">
            <rect x="6.6" y="1.2" width="2.8" height="1.6" rx=".6" opacity="0.55" />
            <rect x="6.6" y="3.3" width="2.8" height="6.2" />
            <path d="M6.6 10h2.8L8 12.9z" />
          </g>
        </g>
      {:else if symbol === 'unread'}
        <path
          d="M3.6 2.8h8.8a1.8 1.8 0 0 1 1.8 1.8v4.6a1.8 1.8 0 0 1-1.8 1.8H8.2L5 13.6V11H3.6a1.8 1.8 0 0 1-1.8-1.8V4.6a1.8 1.8 0 0 1 1.8-1.8z"
          fill="currentColor"
        />
      {:else if symbol === 'archived'}
        <path
          d="M2 3.25h12v2.5H2zM3 5.75v7h10v-7M6.5 8.5h3"
          fill="none"
          stroke="currentColor"
          stroke-width="1.3"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
      {/if}
    </svg>
  </span>
{/if}

<style>
  .slot {
    display: grid;
    width: calc(16px * var(--iris-text-scale, 1));
    height: calc(16px * var(--iris-text-scale, 1));
    flex-shrink: 0;
    place-items: center;
  }

  svg {
    display: block;
    /* Fills the slot, which follows the text size of the region it is in. */
    width: 100%;
    height: 100%;
    overflow: visible;
  }

  .approval {
    color: var(--warn);
    filter: drop-shadow(0 0 2.5px var(--warn-glow));
    animation: status-blink 1s steps(1, end) infinite;
  }

  .failed {
    color: var(--err);
  }

  .queued,
  .thinking,
  .tool,
  .writing {
    color: var(--info);
  }

  .unread {
    color: var(--ok);
    filter: drop-shadow(0 0 1.5px var(--ok));
  }

  .archived {
    color: var(--text-dim);
    opacity: 0.7;
  }

  .archived svg {
    width: calc(11px * var(--iris-text-scale, 1));
    height: calc(11px * var(--iris-text-scale, 1));
  }

  .ring {
    opacity: 0.75;
    transform-origin: 8px 8px;
    animation: status-spin 4s linear infinite;
  }

  .lobe {
    fill-opacity: 0.4;
    animation: status-lobe 1.6s ease-in-out infinite;
  }

  .lobe-late {
    animation-delay: -0.35s;
  }

  .crank {
    transform-origin: 10.6px 5.4px;
    animation: status-crank 1.1s cubic-bezier(0.6, 0, 0.3, 1) infinite alternate;
  }

  .pencil {
    animation: status-pencil 1.5s linear infinite;
  }

  .scribble {
    stroke-dasharray: 11 11;
    animation: status-scribble 1.5s linear infinite;
  }

  @keyframes status-blink {
    0%,
    55% {
      opacity: 1;
    }
    56%,
    100% {
      opacity: 0.2;
    }
  }

  @keyframes status-spin {
    to {
      transform: rotate(360deg);
    }
  }

  @keyframes status-lobe {
    0%,
    100% {
      fill-opacity: 0.18;
    }
    50% {
      fill-opacity: 0.8;
    }
  }

  @keyframes status-crank {
    from {
      transform: rotate(-28deg);
    }
    to {
      transform: rotate(24deg);
    }
  }

  @keyframes status-pencil {
    0% {
      transform: translateX(0);
    }
    85%,
    100% {
      transform: translateX(7.5px);
    }
  }

  @keyframes status-scribble {
    0% {
      stroke-dashoffset: 11;
    }
    85%,
    100% {
      stroke-dashoffset: 2.5;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .approval,
    .ring,
    .lobe,
    .crank,
    .pencil,
    .scribble {
      animation: none;
    }
  }
</style>

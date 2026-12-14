<script lang="ts">
  import { untrack, type Snippet } from 'svelte';

  interface Props {
    tasks?: boolean;
    shift: number;
    autoTuck: boolean;
    tucked: boolean;
    listOpen: boolean;
    working: boolean;
    summary: string;
    toggleTuck: () => void;
    toggleList: () => void;
    icon: Snippet;
    action?: Snippet;
    children: Snippet;
  }

  let { tasks = false, shift, autoTuck, tucked, listOpen, working, summary,
    toggleTuck, toggleList, icon, action, children }: Props = $props();
  const name = $derived(tasks ? 'background tasks pane' : 'agent pane');

  /** Where a height set by hand is kept, with the other small preferences of the webview. */
  const HEIGHT_KEY = untrack(() => tasks ? 'iris.taskPaneHeight' : 'iris.agentPaneHeight');
  /** The least height the handle sets: the header and about two rows. */
  const MIN_HEIGHT = 120;
  /** One press of an arrow key on the handle. */
  const HEIGHT_STEP = 24;
  /** The margin the pane keeps above and below it on the stage (`--agent-pane-edge`, twice). */
  const STAGE_MARGIN = 28;

  const uid = $props.id();
  const paneId = `agent-pane-${uid}`;
  const listId = `agent-pane-list-${uid}`;
  function storedHeight(): number | null {
    try {
      const value = Number.parseFloat(localStorage.getItem(HEIGHT_KEY) ?? '');
      return Number.isFinite(value) && value > 0 ? Math.max(MIN_HEIGHT, Math.round(value)) : null;
    } catch {
      return null;
    }
  }

  function storeHeight(value: number | null) {
    try {
      if (value === null) localStorage.removeItem(HEIGHT_KEY);
      else localStorage.setItem(HEIGHT_KEY, String(value));
    } catch {
      // A webview without storage keeps the height for this chat only.
    }
  }

  let layerEl = $state<HTMLElement | null>(null);
  let glowEl = $state<HTMLElement | null>(null);
  /** The height set by hand, in pixels; null while the pane fits its rows. */
  let userHeight = $state(untrack(storedHeight));
  /** The tallest the stage allows, read when the handle is used; null before that. */
  let ceiling = $state<number | null>(null);
  let drag: { startY: number; startHeight: number } | null = null;

  /**
   * Reads the stage once, at the start of a drag or a key press, never while moving. Returns
   * the height the pane is shown at: a height kept from a taller window is capped by the
   * stage, so resizing starts from what is on screen and not from the stored figure.
   */
  function measure(): number {
    const stack = layerEl?.parentElement;
    const stage = stack && stack.classList.contains('iris-working-stack') && stack.childElementCount === 2
      ? stack.clientHeight / 2 - 12
      : layerEl?.clientHeight ?? 0;
    ceiling = stage > 0 ? Math.max(MIN_HEIGHT, stage - STAGE_MARGIN) : null;
    return clampHeight(userHeight ?? glowEl?.getBoundingClientRect().height ?? MIN_HEIGHT);
  }

  function clampHeight(value: number): number {
    return Math.round(Math.max(MIN_HEIGHT, Math.min(ceiling ?? Number.POSITIVE_INFINITY, value)));
  }

  function startResize(event: PointerEvent) {
    if (event.button !== 0) return;
    event.preventDefault();
    drag = { startY: event.clientY, startHeight: measure() };
    const handle = event.currentTarget as HTMLElement;
    if (event.pointerId !== undefined) handle.setPointerCapture?.(event.pointerId);
  }

  function moveResize(event: PointerEvent) {
    if (!drag) return;
    const delta = event.clientY - drag.startY;
    if (delta === 0 && userHeight === null) return;
    // The pane is centred, so its bottom edge moves half as far as its height changes.
    userHeight = clampHeight(drag.startHeight + 2 * delta);
  }

  function endResize() {
    if (!drag) return;
    drag = null;
    if (userHeight !== null) storeHeight(userHeight);
  }

  function resetHeight() {
    drag = null;
    userHeight = null;
    storeHeight(null);
  }

  function resizeByKey(event: KeyboardEvent) {
    let next: number;
    if (event.key === 'ArrowDown') next = measure() + HEIGHT_STEP;
    else if (event.key === 'ArrowUp') next = measure() - HEIGHT_STEP;
    else if (event.key === 'Home') next = (measure(), MIN_HEIGHT);
    else if (event.key === 'End' && (measure(), ceiling !== null)) next = ceiling!;
    else if (event.key === 'Enter') {
      event.preventDefault();
      resetHeight();
      return;
    } else return;
    event.preventDefault();
    userHeight = clampHeight(next);
    storeHeight(userHeight);
  }
</script>

<div
  class="iris-agent-pane-layer"
  class:iris-agent-pane-layer-over={autoTuck && !tucked}
  style="--agent-pane-shift:{Math.max(0, shift)}px"
  data-agent-pane-layer={tasks ? undefined : true} data-task-pane-layer={tasks ? true : undefined}
  bind:this={layerEl}
>
  <div
    class="iris-agent-pane"
    class:iris-agent-pane-tucked={tucked}
    class:iris-agent-pane-collapsed={!listOpen}
    data-agent-pane={tasks ? undefined : true} data-task-pane={tasks ? true : undefined}
    data-tucked={tucked ? 'true' : 'false'}
  >
    <button
      type="button"
      class="iris-agent-pane-tick iris-float iris-focus-ring"
      aria-label="{tasks ? 'Background tasks' : 'Agent pane'}: {summary}"
      aria-expanded={!tucked}
      aria-controls={paneId}
      title={tucked ? `Show the ${name}` : `Tuck the ${name} away`}
      data-agent-pane-tick={tasks ? undefined : true} data-task-pane-tick={tasks ? true : undefined}
      onclick={toggleTuck}
    >
      {#if tucked && working}
        <span class="iris-agent-pane-pulse" data-agent-pane-pulse={tasks ? undefined : true} data-task-pane-pulse={tasks ? true : undefined} aria-hidden="true"></span>
      {/if}
      <svg class="iris-agent-pane-tick-chevron" viewBox="0 0 8 12" width="7" height="10" aria-hidden="true">
        <path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" />
      </svg>
      <span class="iris-agent-pane-tick-bar" aria-hidden="true"></span>
    </button>

    <div
      class="iris-agent-pane-glow"
      class:iris-agent-pane-sized={listOpen && userHeight !== null}
      style={listOpen && userHeight !== null ? `--agent-pane-height:${userHeight}px` : undefined}
      data-agent-pane-glow={tasks ? undefined : true} data-task-pane-glow={tasks ? true : undefined}
      bind:this={glowEl}
    >
      <div
        id={paneId}
        class="iris-agent-pane-island iris-float"
        role="region"
        aria-label={tasks ? 'Background tasks' : 'Sub-agents'}
        inert={tucked}
        data-agent-pane-island={tasks ? undefined : true} data-task-pane-island={tasks ? true : undefined}
      >
        <div class="iris-agent-pane-head">
          {@render icon()}
          <span class="iris-agent-pane-title text-scaled-[11.5px]" title={summary} data-agent-pane-summary={tasks ? undefined : true} data-task-pane-summary={tasks ? true : undefined}>
            {summary}
          </span>
          {@render action?.()}
          <button
            type="button"
            class="iris-agent-pane-chevron iris-focus-ring"
            aria-label={tasks ? 'Background task list' : 'Sub-agent list'}
            aria-expanded={listOpen}
            aria-controls={listId}
            title={`${summary}\n${listOpen ? 'Collapse the list' : 'Expand the list'}`}
            data-agent-pane-collapse={tasks ? undefined : true} data-task-pane-collapse={tasks ? true : undefined}
            onclick={toggleList}
          >
            <svg viewBox="0 0 12 8" width="10" height="7" aria-hidden="true">
              <path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
        </div>
        {#if listOpen}
          <div id={listId} class="iris-agent-pane-list" data-agent-pane-list={tasks ? undefined : true} data-task-pane-list={tasks ? true : undefined}>
            {@render children()}
          </div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions -->
          <div
            class="iris-agent-pane-resize iris-focus-ring"
            role="separator"
            aria-orientation="horizontal"
            aria-label="Resize the {name}"
            aria-controls={listId}
            aria-valuemin={MIN_HEIGHT}
            aria-valuemax={Math.max(ceiling ?? 0, userHeight ?? 0, MIN_HEIGHT)}
            aria-valuenow={userHeight ?? MIN_HEIGHT}
            aria-valuetext={userHeight === null ? 'Fits its rows' : `${userHeight} pixels tall`}
            tabindex="0"
            title="Drag to resize. Double-click to fit the rows."
            data-agent-pane-resize={tasks ? undefined : true} data-task-pane-resize={tasks ? true : undefined}
            onpointerdown={startResize}
            onpointermove={moveResize}
            onpointerup={endResize}
            onpointercancel={endResize}
            ondblclick={resetHeight}
            onkeydown={resizeByKey}
          >
            <span class="iris-agent-pane-resize-grip" aria-hidden="true"></span>
          </div>
        {/if}
      </div>
    </div>
  </div>
</div>

<style>
  :global {
    /* Covers the stage without taking its clicks, and clips the part of a tucked pane that
       is past its right edge. That edge stands off the stage's by the width the host
       reserves there, so a tucked pane is never drawn over what is docked in that room.
       It is a size container: the pane inside is measured against the stage (`cqh`, and
       the header's `@container` rule), not against the window. */
    .iris-agent-pane-layer {
      --agent-pane-ease: cubic-bezier(0.2, 0.85, 0.25, 1);
      /* The least width the pane is laid out in when it is pulled out on a narrow stage:
         its island, tick and margins. */
      --agent-pane-room: 372px;
      position: absolute;
      inset: 0;
      right: var(--agent-pane-shift, 0px);
      z-index: 30;
      overflow: hidden;
      overflow: clip;
      container-type: size;
      pointer-events: none;
      transition: right 300ms var(--agent-pane-ease);
    }
    /* Pulled out on a stage too narrow for it and its neighbour: the layer keeps the pane's
       room, or the whole stage when that is less, and lies over the neighbour. With enough
       room beside the neighbour this changes nothing. */
    .iris-agent-pane-layer-over {
      right: min(var(--agent-pane-shift, 0px), max(0px, 100% - var(--agent-pane-room)));
      z-index: 36;
    }

    /* Centred on the stage's right edge. One transform carries both the centring and the
       slide (`--agent-pane-x`), so tucking never moves the pane up or down. */
    .iris-agent-pane {
      --agent-pane-tick: 26px;
      --agent-pane-edge: 14px;
      --agent-pane-x: 0px;
      position: absolute;
      top: 50%;
      right: 16px;
      display: flex;
      align-items: center;
      max-width: calc(100% - 24px);
      pointer-events: auto;
      transform: translate(var(--agent-pane-x), -50%);
      transition:
        right 300ms var(--agent-pane-ease),
        transform 300ms var(--agent-pane-ease);
    }
    /* Tucked: everything but the tick is past the edge the pane stands against. */
    .iris-agent-pane-tucked {
      --agent-pane-x: calc(100% - var(--agent-pane-tick));
      right: 0;
    }
    /* A pane that has just appeared comes in from past the right edge, already centred. */
    @starting-style {
      .iris-agent-pane {
        transform: translate(calc(100% + 16px), -50%);
      }
    }

    .iris-agent-pane-tick {
      z-index: 2;
      display: flex;
      flex: none;
      flex-direction: column;
      align-items: center;
      justify-content: center;
      gap: 4px;
      width: var(--agent-pane-tick);
      height: 52px;
      padding: 0;
      border: 0;
      border-radius: 12px 0 0 12px;
      color: var(--text-muted);
      cursor: pointer;
      transition: color 150ms ease;
    }
    /* Beside a pane that is only its header, the tick is no taller than the header. */
    .iris-agent-pane-collapsed .iris-agent-pane-tick {
      height: 34px;
      gap: 2px;
    }
    .iris-agent-pane-collapsed .iris-agent-pane-tick-bar {
      height: 8px;
    }
    .iris-agent-pane-tick:hover {
      color: var(--ink);
    }
    .iris-agent-pane-tick-chevron {
      transition: transform 300ms var(--agent-pane-ease);
    }
    /* Points the way the pane will go: right to tuck it, left to pull it out. */
    .iris-agent-pane-tucked .iris-agent-pane-tick-chevron {
      transform: rotate(180deg);
    }
    .iris-agent-pane-tick-bar {
      width: 3px;
      height: 14px;
      border-radius: 999px;
      background: var(--agent-pane-tick-bar);
      transition:
        background 150ms ease,
        height 150ms ease;
    }
    .iris-agent-pane-tick:hover .iris-agent-pane-tick-bar {
      height: 18px;
      background: var(--accent-ink);
    }
    .iris-agent-pane-collapsed .iris-agent-pane-tick:hover .iris-agent-pane-tick-bar {
      height: 10px;
    }
    .iris-agent-pane-pulse {
      width: 6px;
      height: 6px;
      border-radius: 50%;
      background: var(--accent);
      box-shadow: 0 0 8px var(--accent);
      animation: iris-agent-pane-breathe 1.6s ease-in-out infinite;
    }

    /* The accent light under the pane, on a box of its own so the glass keeps its shadow.
       It is never taller than the stage less a margin above and below: past that the
       island's list gives up the height and scrolls, so no row is cut by the layer. */
    .iris-agent-pane-glow {
      display: flex;
      flex-direction: column;
      min-width: 0;
      max-height: calc(100cqh - 2 * var(--agent-pane-edge));
      border-radius: 18px;
      box-shadow: 0 4px 14px -6px var(--agent-pane-glow);
    }
    .iris-agent-pane-island {
      position: relative;
      display: flex;
      flex-direction: column;
      width: 320px;
      max-width: 100%;
      min-height: 0;
      overflow: hidden;
      border-radius: 18px;
      transition: opacity 220ms ease;
    }
    .iris-agent-pane-collapsed .iris-agent-pane-island {
      width: auto;
    }
    .iris-agent-pane-tucked .iris-agent-pane-island {
      opacity: 0.25;
    }

    /* The whole header collapses and expands the list: the chevron button is stretched
       over it, and the Compare pill sits above that. Only the count line gives way when
       the pane is narrow; the logos, Compare and the chevron keep their width. */
    .iris-agent-pane-head {
      position: relative;
      display: flex;
      flex: none;
      align-items: center;
      gap: 7px;
      padding: 6px 10px;
      transition: background 150ms ease;
    }
    .iris-agent-pane-head:hover {
      background: var(--subagent-row-wash-hover);
    }
    .iris-agent-pane-logos {
      display: flex;
      flex: none;
      align-items: center;
      gap: 1px;
    }
    .iris-agent-pane-more {
      padding-left: 2px;
      color: var(--text-dim);
      font-family: var(--font-mono);
    }
    .iris-agent-pane-title {
      flex: 1;
      min-width: 0;
      overflow: hidden;
      color: var(--ink);
      font-weight: 600;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .iris-agent-pane-compare {
      position: relative;
      z-index: 1;
      flex: none;
      padding: 2px 8px;
      border: 0;
      border-radius: 999px;
      background: var(--subagent-pill-quiet);
      color: var(--text-muted);
      font-weight: 500;
      white-space: nowrap;
      cursor: pointer;
      transition:
        background 150ms ease,
        color 150ms ease;
    }
    .iris-agent-pane-compare:hover {
      background: var(--subagent-pill-quiet-hover);
      color: var(--ink);
    }
    .iris-agent-pane-chevron {
      display: inline-flex;
      flex: none;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      padding: 0;
      border: 0;
      border-radius: 999px;
      background: transparent;
      color: var(--text-dim);
      cursor: pointer;
    }
    .iris-agent-pane-chevron::after {
      content: '';
      position: absolute;
      inset: 0;
    }
    .iris-agent-pane-chevron svg {
      transition: transform 200ms ease;
    }
    .iris-agent-pane-chevron[aria-expanded='true'] svg {
      transform: rotate(180deg);
    }
    /* A stage narrower than the header: the logos go first, so Compare and the chevron
       are never the part that is cut. */
    @container (max-width: 270px) {
      .iris-agent-pane-logos {
        display: none;
      }
    }

    /* As tall as its rows. It scrolls only on a stage too short for them (the cap on
       `.iris-agent-pane-glow`) or under a height set from the handle. */
    .iris-agent-pane-list {
      display: flex;
      flex: 0 1 auto;
      flex-direction: column;
      gap: 2px;
      min-height: 0;
      overflow-y: auto;
      padding: 4px 5px 6px;
      border-top: 1px solid var(--glass-hairline);
    }
    /* A height set from the handle. The ceiling on `.iris-agent-pane-glow` still wins, so a
       height kept from a taller window never cuts the pane. */
    .iris-agent-pane-sized {
      height: var(--agent-pane-height);
    }
    .iris-agent-pane-sized .iris-agent-pane-island,
    .iris-agent-pane-sized .iris-agent-pane-list {
      flex: 1 1 auto;
    }
    /* Rows never give up their own height to a short list: the list scrolls instead. */
    .iris-agent-pane-list > *,
    .iris-agent-pane-run > * {
      flex: none;
    }

    /* Finished older runs, behind one quiet line at the end of the list. */
    .iris-agent-pane-earlier,
    .iris-agent-pane-earlier-runs,
    .iris-agent-pane-run {
      display: flex;
      flex-direction: column;
      gap: 2px;
    }
    .iris-agent-pane-earlier {
      margin-top: 2px;
      padding-top: 3px;
      border-top: 1px solid var(--glass-hairline);
    }
    .iris-agent-pane-earlier-toggle {
      display: flex;
      align-items: center;
      gap: 6px;
      width: 100%;
      padding: 3px 9px 3px 10px;
      border: 0;
      border-radius: 10px;
      background: transparent;
      color: var(--text-muted);
      font-weight: 500;
      text-align: left;
      cursor: pointer;
      transition:
        background 150ms ease,
        color 150ms ease;
    }
    .iris-agent-pane-earlier-toggle:hover {
      background: var(--subagent-row-wash-hover);
      color: var(--ink);
    }
    .iris-agent-pane-earlier-toggle svg {
      flex: none;
      transition: transform 200ms ease;
    }
    .iris-agent-pane-earlier-toggle[aria-expanded='true'] svg {
      transform: rotate(90deg);
    }
    /* One run: its number, a rule, and how it ended. */
    .iris-agent-pane-run-head {
      display: flex;
      align-items: center;
      gap: 6px;
      padding: 4px 9px 1px 10px;
      color: var(--text-dim);
      white-space: nowrap;
    }
    .iris-agent-pane-run-name {
      font-weight: 600;
      letter-spacing: 0.02em;
    }
    .iris-agent-pane-run-rule {
      flex: 1;
      height: 1px;
      background: var(--glass-hairline);
    }

    /* The handle lies over the list's bottom padding, so it adds no height of its own. */
    .iris-agent-pane-resize {
      position: absolute;
      right: 0;
      bottom: 0;
      left: 0;
      z-index: 1;
      display: flex;
      align-items: center;
      justify-content: center;
      height: 7px;
      cursor: ns-resize;
      touch-action: none;
    }
    .iris-agent-pane-resize-grip {
      width: 28px;
      height: 3px;
      border-radius: 999px;
      background: var(--agent-pane-tick-bar);
      opacity: 0;
      transition:
        opacity 150ms ease,
        background 150ms ease;
    }
    .iris-agent-pane-island:hover .iris-agent-pane-resize-grip {
      opacity: 0.55;
    }
    .iris-agent-pane-resize:hover .iris-agent-pane-resize-grip,
    .iris-agent-pane-resize:focus-visible .iris-agent-pane-resize-grip {
      background: var(--accent-ink);
      opacity: 1;
    }

    @keyframes iris-agent-pane-breathe {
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
      .iris-agent-pane-layer,
      .iris-agent-pane,
      .iris-agent-pane-island,
      .iris-agent-pane-tick-chevron,
      .iris-agent-pane-tick-bar,
      .iris-agent-pane-chevron svg,
      .iris-agent-pane-earlier-toggle,
      .iris-agent-pane-earlier-toggle svg,
      .iris-agent-pane-resize-grip {
        transition: none;
      }
      .iris-agent-pane-pulse {
        animation: none;
      }
    }

    /* Only form a stack when both layers exist. Each clips its own slide at the
       stream edge. Vertical sizing still refers to the stage, via the stack. */
    .iris-working-stack {
      display: contents;
    }
    .iris-working-stack:has([data-agent-pane-layer] + [data-task-pane-layer]) {
      position: absolute;
      inset: 0;
      container-type: size;
      display: flex;
      flex-direction: column;
      justify-content: center;
      pointer-events: none;
      z-index: 30;

      &:has(.iris-agent-pane-layer-over) {
        z-index: 36;
      }
      .iris-agent-pane-layer {
        position: relative;
        inset: auto;
        flex: none;
        container-type: inline-size;
        padding-block: 6px;
        margin-right: var(--agent-pane-shift);
        transition-property: margin-right;
      }
      .iris-agent-pane-layer-over {
        margin-right: min(var(--agent-pane-shift), max(0px, 100% - var(--agent-pane-room)));
      }
      .iris-agent-pane {
        position: relative;
        top: auto;
        margin-left: auto;
        width: fit-content;
        translate: 0 50%;
      }
      .iris-agent-pane-glow {
        max-height: calc(50cqh - 20px);
      }
    }
  }
</style>

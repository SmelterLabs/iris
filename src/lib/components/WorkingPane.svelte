<script lang="ts">
  import { tick, untrack, type Snippet } from 'svelte';

  interface Props {
    tasks?: boolean;
    tucked: boolean;
    /** False when another place shows the count: the tucked pane leaves nothing at the edge. */
    handle?: boolean;
    listOpen: boolean;
    working: boolean;
    activeCount?: number;
    heading?: string;
    summary: string;
    toggleTuck: () => void;
    toggleList: () => void;
    icon?: Snippet;
    action?: Snippet;
    children: Snippet;
  }

  let {
    tasks = false,
    tucked,
    handle = true,
    listOpen,
    working,
    activeCount,
    heading,
    summary,
    toggleTuck,
    toggleList,
    icon,
    action,
    children,
  }: Props = $props();
  const name = $derived(tasks ? 'background tasks pane' : 'agent pane');
  const effectiveActiveCount = $derived(activeCount ?? (working ? 1 : 0));
  const isWorking = $derived(effectiveActiveCount > 0 || (activeCount === undefined && working));
  const fullSummary = $derived(heading ? (summary ? `${heading} · ${summary}` : heading) : summary);
  const handleLabel = $derived(
    tasks
      ? summary
        ? `Background tasks: ${summary}`
        : 'Background tasks'
      : `Agent pane: ${summary}`,
  );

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
  let tuckBtn = $state<HTMLButtonElement | null>(null);
  let handleBtn = $state<HTMLButtonElement | null>(null);
  /** The height set by hand, in pixels; null while the pane fits its rows. */
  let userHeight = $state(untrack(storedHeight));
  /** The tallest the stage allows, read when the handle is used; null before that. */
  let ceiling = $state<number | null>(null);
  let drag: { startY: number; startHeight: number } | null = null;

  async function handleTuck() {
    const moveFocus = document.activeElement === tuckBtn;
    toggleTuck();
    if (moveFocus) {
      await tick();
      handleBtn?.focus();
    }
  }

  async function handleUntuck() {
    const moveFocus = document.activeElement === handleBtn;
    toggleTuck();
    if (moveFocus) {
      await tick();
      tuckBtn?.focus();
    }
  }

  /**
   * Reads the stage once, at the start of a drag or a key press, never while moving. Returns
   * the height the pane is shown at: a height kept from a taller window is capped by the
   * stage, so resizing starts from what is on screen and not from the stored figure.
   */
  function measure(): number {
    const stack = layerEl?.parentElement;
    const stage = stack && stack.classList.contains('iris-working-stack') && stack.childElementCount === 2 && handle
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
    // A centred pane's bottom edge moves half as far as its height changes.
    userHeight = clampHeight(drag.startHeight + (handle ? 2 : 1) * delta);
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
  class:iris-agent-pane-from-top={!handle}
  data-agent-pane-layer={tasks ? undefined : true} data-task-pane-layer={tasks ? true : undefined}
  bind:this={layerEl}
>
  {#if tucked && handle}
    <button
      type="button"
      class="iris-agent-pane-handle iris-float iris-focus-ring"
      class:iris-agent-pane-handle-working={isWorking}
      class:iris-agent-pane-handle-idle={!isWorking}
      aria-label={handleLabel}
      aria-expanded="false"
      aria-controls={paneId}
      title="Show the {name}"
      data-agent-pane-handle={tasks ? undefined : true}
      data-task-pane-handle={tasks ? true : undefined}
      bind:this={handleBtn}
      onclick={handleUntuck}
    >
      {#if isWorking}
        <svg
          class="iris-working-spinner"
          viewBox="0 0 12 12"
          width="10"
          height="10"
          aria-hidden="true"
          data-agent-pane-spinner={tasks ? undefined : true}
          data-task-pane-spinner={tasks ? true : undefined}
          data-step-motion
        >
          <circle class="iris-working-spinner-track" cx="6" cy="6" r="4.25" fill="none" stroke-width="1.5" />
          <circle
            class="iris-working-spinner-arc"
            cx="6"
            cy="6"
            r="4.25"
            fill="none"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-dasharray="10 18"
          />
        </svg>
        <span
          class="iris-agent-pane-handle-count"
          data-agent-pane-count={tasks ? undefined : true}
          data-task-pane-count={tasks ? true : undefined}
        >{effectiveActiveCount}</span>
      {:else}
        <svg
          class="iris-agent-pane-handle-chevron"
          viewBox="0 0 8 12"
          width="6"
          height="9"
          aria-hidden="true"
        >
          <path d="M6.2 1.5 1.8 6l4.4 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      {/if}
    </button>
  {/if}

  <div
    class="iris-agent-pane"
    class:iris-task-pane={tasks}
    class:iris-agent-pane-tucked={tucked}
    class:iris-agent-pane-collapsed={!listOpen}
    data-agent-pane={tasks ? undefined : true} data-task-pane={tasks ? true : undefined}
    data-tucked={tucked ? 'true' : 'false'}
  >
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
          {@render icon?.()}
          <span
            class="iris-agent-pane-title text-scaled-[11.5px]"
            title={fullSummary}
            data-agent-pane-summary={tasks ? undefined : true}
            data-task-pane-summary={tasks ? true : undefined}
          >
            {#if heading}
              <span class="iris-agent-pane-heading">{heading}</span>{#if summary}<span class="iris-agent-pane-count">{' '}· {summary}</span>{/if}
            {:else}
              {summary}
            {/if}
          </span>
          {@render action?.()}
          <button
            type="button"
            class="iris-agent-pane-chevron iris-focus-ring"
            aria-label={tasks ? 'Background task list' : 'Sub-agent list'}
            aria-expanded={listOpen}
            aria-controls={listId}
            title={`${fullSummary}\n${listOpen ? 'Collapse the list' : 'Expand the list'}`}
            data-agent-pane-collapse={tasks ? undefined : true} data-task-pane-collapse={tasks ? true : undefined}
            onclick={toggleList}
          >
            <svg viewBox="0 0 12 8" width="9" height="6" aria-hidden="true">
              <path d="M1.5 1.5 6 6l4.5-4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          </button>
          <button
            type="button"
            class="iris-agent-pane-tuck iris-focus-ring"
            aria-label="Tuck the {name} away"
            aria-expanded={!tucked}
            aria-controls={paneId}
            title="Tuck the {name} away"
            data-agent-pane-tuck={tasks ? undefined : true}
            data-task-pane-tuck={tasks ? true : undefined}
            bind:this={tuckBtn}
            onclick={handleTuck}
          >
            <svg viewBox="0 0 8 12" width="6" height="9" aria-hidden="true">
              <path d="M1.8 1.5 6.2 6l-4.4 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" />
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
    /* Clip each drawer at the edge of the chat. Size it against the stage. */
    .iris-agent-pane-layer {
      --agent-pane-ease: cubic-bezier(0.2, 0.85, 0.25, 1);
      position: absolute;
      inset: 0;
      z-index: 30;
      overflow: hidden;
      overflow: clip;
      container-type: size;
      pointer-events: none;
    }
    /* Docked flush to the stage's right edge. One transform carries both the centring and the
       slide (`--agent-pane-x`), so tucking never moves the pane up or down. */
    .iris-agent-pane {
      --agent-pane-edge: 14px;
      --agent-pane-x: 0px;
      position: absolute;
      top: 50%;
      right: 0;
      display: flex;
      align-items: center;
      max-width: calc(100% - 12px);
      pointer-events: auto;
      transform: translate(var(--agent-pane-x), -50%);
      transition: transform 280ms var(--agent-pane-ease);
    }
    /* Opened from the count in the header of a phone: it stands right under it. */
    .iris-agent-pane-from-top .iris-agent-pane {
      top: 8px;
      transform: translate(var(--agent-pane-x), 0);
    }
    /* Tucked: slide the drawer cleanly past the right edge. */
    .iris-agent-pane-tucked {
      --agent-pane-x: 100%;
      pointer-events: none;
    }
    /* A pane that has just appeared comes in from past the right edge, already centred. */
    @starting-style {
      .iris-agent-pane {
        transform: translate(100%, -50%);
      }
    }

    /* Sleek tucked pull-out pill lip ("Handle 1 · Micro Count Chip"). */
    .iris-agent-pane-handle {
      position: absolute;
      top: 50%;
      right: 0;
      z-index: 2;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 4px;
      height: 26px;
      padding: 0 6px 0 7px;
      border: 1px solid var(--working-pane-border);
      border-right: 0;
      border-radius: 999px 0 0 999px;
      box-shadow:
        inset 0 1px 0 var(--glass-edge),
        var(--working-pane-shadow);
      color: var(--text);
      font-weight: 400;
      line-height: 1;
      cursor: pointer;
      pointer-events: auto;
      transform: translate(0, -50%);
      transition:
        padding-right 160ms ease,
        border-color 160ms ease,
        color 160ms ease,
        opacity 180ms ease,
        transform 220ms var(--agent-pane-ease);
    }
    .iris-agent-pane-handle-idle {
      padding: 0 5px 0 6px;
      color: var(--text-dim);
    }
    /* A compact window (the `compact:` variant in app.css): the handle is all there is of
       the pane until it is asked for, so it is tall enough for a thumb. It is no wider than
       the chat's gutter and a message's padding together (28px), so it covers no text. */
    @media (max-width: 767.98px), (max-height: 499.98px) {
      .iris-agent-pane-handle,
      .iris-agent-pane-handle-idle {
        flex-direction: column;
        width: 28px;
        height: 48px;
        padding: 0;
      }
    }
    /* No room for it on a stage that an approval has left almost nothing of. */
    @container (max-height: 59px) {
      .iris-agent-pane-handle {
        display: none;
      }
    }
    .iris-agent-pane-handle:hover {
      padding-right: 9px;
      border-color: var(--working-pane-border-hover);
      color: var(--ink);
    }
    .iris-agent-pane-handle-idle:hover {
      padding-right: 8px;
    }
    @starting-style {
      .iris-agent-pane-handle {
        opacity: 0;
        transform: translate(100%, -50%);
      }
    }
    .iris-agent-pane-handle-count {
      color: var(--ink);
      font-family: var(--font-mono);
      font-size: 11px;
      font-variant-numeric: tabular-nums;
      line-height: 1;
    }
    .iris-working-spinner {
      flex: none;
      overflow: visible;
    }
    .iris-working-spinner-track {
      stroke: var(--working-spinner-track);
    }
    .iris-working-spinner-arc {
      stroke: var(--working-spinner);
      transform-origin: center;
      animation: iris-working-spin 0.9s linear infinite;
    }

    /* The accent light under the pane, on a box of its own so the glass keeps its shadow.
       It is never taller than the stage less a margin above and below: past that the
       island's list gives up the height and scrolls, so no row is cut by the layer. */
    .iris-agent-pane-glow {
      display: flex;
      flex-direction: column;
      min-width: 0;
      max-height: calc(100cqh - 2 * var(--agent-pane-edge));
      border-radius: 10px 0 0 10px;
      box-shadow: 0 4px 14px -8px var(--agent-pane-glow);
    }
    .iris-agent-pane-island {
      position: relative;
      display: flex;
      flex-direction: column;
      width: 264px;
      max-width: 100%;
      min-height: 0;
      overflow: hidden;
      border: 1px solid var(--working-pane-border);
      border-right: 0;
      border-radius: 10px 0 0 10px;
      box-shadow:
        inset 0 1px 0 var(--glass-edge),
        var(--working-pane-shadow);
      transition: opacity 220ms ease;
    }
    .iris-task-pane .iris-agent-pane-island {
      width: 242px;
    }
    .iris-agent-pane-collapsed .iris-agent-pane-island {
      width: auto;
    }
    .iris-agent-pane-tucked .iris-agent-pane-island {
      opacity: 0;
    }

    /* The left side of the header collapses and expands the list: the chevron button stretches
       over it, while Compare and the Tuck chevron sit above at z-index 1. Only the summary
       gives way when the pane is narrow; the logos, Compare and the icon buttons keep their width. */
    .iris-agent-pane-head {
      position: relative;
      display: flex;
      flex: none;
      align-items: center;
      gap: 4px;
      padding: 4px 5px 4px 7px;
      font-weight: 400;
      line-height: 1.2;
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
      font-weight: 400;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .iris-agent-pane-heading {
      color: var(--ink);
      font-weight: 600;
    }
    .iris-agent-pane-count {
      color: var(--text-dim);
      font-weight: 400;
    }
    .iris-agent-pane-compare {
      position: relative;
      z-index: 1;
      flex: none;
      min-height: 20px;
      padding: 2px 6px;
      border: 0;
      border-radius: 999px;
      background: var(--subagent-pill-quiet);
      color: var(--text-muted);
      font-weight: 400;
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
    .iris-agent-pane-chevron,
    .iris-agent-pane-tuck {
      display: inline-flex;
      flex: none;
      align-items: center;
      justify-content: center;
      width: 18px;
      height: 18px;
      padding: 0;
      border: 0;
      border-radius: 5px;
      background: transparent;
      color: var(--text-dim);
      cursor: pointer;
      transition:
        background 150ms ease,
        color 150ms ease;
    }
    .iris-agent-pane-chevron::after {
      content: '';
      position: absolute;
      inset: 0;
    }
    .iris-agent-pane-chevron:hover,
    .iris-agent-pane-tuck:hover {
      color: var(--ink);
    }
    .iris-agent-pane-tuck {
      position: relative;
      z-index: 1;
    }
    .iris-agent-pane-tuck:hover {
      background: var(--subagent-row-wash-hover);
    }
    .iris-agent-pane-chevron svg {
      transition: transform 200ms ease;
    }
    .iris-agent-pane-chevron[aria-expanded='true'] svg {
      transform: rotate(180deg);
    }
    /* A stage narrower than the header: the logos go first, so Compare and the buttons
       are never the part that is cut. */
    @container (max-width: 270px) {
      .iris-agent-pane-logos {
        display: none;
      }
    }

    @media (pointer: coarse) {
      .iris-agent-pane-island {
        width: min(320px, calc(100cqw - 12px));
      }
      .iris-agent-pane-logos {
        display: none;
      }
      .iris-agent-pane-chevron,
      .iris-agent-pane-tuck,
      .iris-agent-pane-compare {
        min-width: 44px;
        min-height: 44px;
      }
      .iris-agent-pane-list :is([data-subagent-state], .iris-task-row.compact, .iris-task-label) {
        min-height: 44px;
      }
    }

    /* As tall as its rows. It scrolls only on a stage too short for them (the cap on
       `.iris-agent-pane-glow`) or under a height set from the handle. */
    .iris-agent-pane-list {
      display: flex;
      flex: 0 1 auto;
      flex-direction: column;
      gap: 1px;
      min-height: 0;
      overflow-y: auto;
      padding: 3px 4px 6px;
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
      gap: 1px;
    }
    .iris-agent-pane-earlier {
      margin-top: 1px;
      padding-top: 1px;
      border-top: 1px solid var(--glass-hairline);
    }
    .iris-agent-pane-earlier-toggle {
      display: flex;
      align-items: center;
      gap: 4px;
      width: 100%;
      padding: 2px 6px;
      border: 0;
      border-radius: 10px;
      background: transparent;
      color: var(--text-muted);
      font-weight: 400;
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
      gap: 4px;
      padding: 2px 6px 1px;
      color: var(--text-dim);
      white-space: nowrap;
    }
    .iris-agent-pane-run-name {
      font-weight: 400;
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

    @keyframes iris-working-spin {
      to {
        transform: rotate(360deg);
      }
    }

    @media (prefers-reduced-motion: reduce) {
      .iris-agent-pane-layer,
      .iris-agent-pane,
      .iris-agent-pane-island,
      .iris-agent-pane-handle,
      .iris-agent-pane-chevron svg,
      .iris-agent-pane-tuck,
      .iris-agent-pane-earlier-toggle,
      .iris-agent-pane-earlier-toggle svg,
      .iris-agent-pane-resize-grip {
        transition: none;
      }
      .iris-working-spinner-arc {
        animation: none;
      }
    }

    /* Only form a stack when both layers exist. Each clips its own slide at the
       chat edge. Vertical sizing still refers to the stage, via the stack. */
    .iris-working-stack {
      display: contents;
    }
    .iris-working-stack:has([data-agent-pane-layer] + [data-task-pane-layer]:not(.iris-agent-pane-from-top)) {
      position: absolute;
      inset: 0;
      container-type: size;
      display: flex;
      flex-direction: column;
      justify-content: center;
      pointer-events: none;
      z-index: 30;

      .iris-agent-pane-layer {
        position: relative;
        inset: auto;
        flex: none;
        min-height: 32px;
        container-type: inline-size;
        padding-block: 3px;
      }
      .iris-agent-pane {
        position: relative;
        top: auto;
        margin-left: auto;
        width: fit-content;
        translate: 0 50%;
      }
      .iris-agent-pane-tucked {
        height: 26px;
        overflow: hidden;
      }
      .iris-agent-pane-glow {
        max-height: calc(50cqh - 20px);
      }
    }
  }
</style>

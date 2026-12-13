<script lang="ts">
  import { onMount, tick } from 'svelte';
  import ChatArea from '../lib/components/ChatArea.svelte';
  import ChatWorkspace from '../lib/components/ChatWorkspace.svelte';
  import {
    CHAT_WIDTH_OPTIONS,
    resolveChatColumnWidth,
    type ChatWidthMode,
  } from '../lib/chatWidth';
  import { MESSAGE_TIME_LANE_REM, resolveBubbleMaxWidth } from '../lib/chatBubbles';
  import { createInitialRunState } from '../lib/runs';
  import type { ActiveRunState } from '../lib/types';
  import { CHECK_SESSION, STREAM_REPLY, STREAM_USER_TEXT } from './chatWidthFixtures';

  /**
   * Chat width layout check. The chat area sits between a stand-in sidebar and a stand-in
   * side panel. Drag the sliders to squeeze it, or press "Run check" to measure every
   * width mode against a set of panel widths: the column itself, and every bubble in it
   * (which edge it is anchored to and how wide it may be). "Stream a reply" plays a reply
   * word by word and reports whether any bubble changed width or moved while it ran.
   */
  interface Scenario {
    name: string;
    left: number;
    right: number;
  }

  interface CheckRow {
    scenario: string;
    mode: ChatWidthMode;
    areaWidth: number;
    columnWidth: number;
    expectedWidth: number;
    problems: string[];
  }

  const SCENARIOS: Scenario[] = [
    { name: 'No panels', left: 0, right: 0 },
    { name: 'Sidebar 320', left: 320, right: 0 },
    { name: 'Sidebar 520 (dragged wider)', left: 520, right: 0 },
    { name: 'Side panel 360', left: 0, right: 360 },
    { name: 'Sidebar 320 + side panel 360', left: 320, right: 360 },
    { name: 'Sidebar 320 + side panel 640', left: 320, right: 640 },
    { name: 'Chat area squeezed small', left: 320, right: -1 },
  ];
  /** Smallest chat area width the check squeezes to (and the "squeezed small" scenario). */
  const SMALL_AREA = 300;
  const TOLERANCE = 0.75;

  let mode = $state<ChatWidthMode>('comfortable');
  let left = $state(320);
  let right = $state(0);
  let rows = $state<CheckRow[]>([]);
  let verdict = $state<'idle' | 'running' | 'pass' | 'fail'>('idle');
  let rowEl = $state<HTMLDivElement | null>(null);
  let liveArea = $state(0);
  let liveColumn = $state(0);
  let draft = $state('');
  let run = $state<ActiveRunState | null>(null);
  let streamVerdict = $state<'idle' | 'running' | 'pass' | 'fail'>('idle');
  let streamDetail = $state('');
  /** Pause between two streamed words, in milliseconds. */
  const STREAM_WORD_DELAY = 30;

  function px(value: string): number {
    return Number.parseFloat(value) || 0;
  }

  async function settle() {
    await tick();
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
  }

  function measure(scenario: string, current: ChatWidthMode): CheckRow {
    const problems: string[] = [];
    const area = rowEl?.querySelector<HTMLElement>('.iris-chat-area');
    const scroller = area?.querySelector<HTMLElement>('.iris-chat-scroll-gutter');
    const composer = area?.querySelector<HTMLElement>('[data-composer]');
    const columns = Array.from(area?.querySelectorAll<HTMLElement>('.iris-chat-column') ?? []);
    if (!area || !scroller || !composer || columns.length < 2) {
      return {
        scenario,
        mode: current,
        areaWidth: 0,
        columnWidth: 0,
        expectedWidth: 0,
        problems: ['transcript column and composer column were not both found'],
      };
    }

    const areaBox = area.getBoundingClientRect();
    const rowBox = rowEl!.getBoundingClientRect();
    const scrollerStyle = getComputedStyle(scroller);
    const remPx = px(getComputedStyle(document.documentElement).fontSize);
    // Space the transcript leaves for the column: its client box minus the gutters.
    const available =
      scroller.clientWidth - px(scrollerStyle.paddingLeft) - px(scrollerStyle.paddingRight);
    const expectedWidth = resolveChatColumnWidth(current, available, remPx);
    const expectedLeft = areaBox.left + px(scrollerStyle.paddingLeft) + (available - expectedWidth) / 2;

    const boxes = columns.map((el) => el.getBoundingClientRect());
    boxes.push(composer.getBoundingClientRect());
    const first = boxes[0];
    if (Math.abs(first.left - expectedLeft) > TOLERANCE) {
      problems.push('transcript is not centered between the chat gutters');
    }
    for (const box of boxes) {
      if (Math.abs(box.width - expectedWidth) > TOLERANCE) {
        problems.push(`column is ${box.width.toFixed(1)}px, expected ${expectedWidth.toFixed(1)}px`);
      }
      if (Math.abs(box.left - first.left) > TOLERANCE || Math.abs(box.width - first.width) > TOLERANCE) {
        problems.push('transcript and composer do not line up');
      }
      if (box.left < areaBox.left - TOLERANCE || box.right > areaBox.right + TOLERANCE) {
        problems.push('column leaves the chat area');
      }
    }
    const panels = Array.from(rowEl!.querySelectorAll<HTMLElement>(':scope > aside'));
    const panelsWidth = panels.reduce((sum, el) => sum + el.getBoundingClientRect().width, 0);
    if (Math.abs(areaBox.width - (rowBox.width - panelsWidth)) > TOLERANCE) {
      problems.push('chat area did not take exactly the space the panels left');
    }
    if ([document.documentElement, area, scroller, composer].some((el) => el.scrollWidth > el.clientWidth + 1)) {
      problems.push('content overflows sideways');
    }

    // Bubbles: yours touch the right edge of the column, the agent's the left edge, none
    // is wider than its share, and the ones marked wide use all of it. A timed bubble's
    // share leaves the timestamp lane free, and its timestamp sits beside it, centred,
    // on the side facing the middle and inside the column.
    const bubbles = Array.from(columns[0].querySelectorAll<HTMLElement>('.iris-bubble'));
    if (bubbles.length === 0) problems.push('no bubbles were found in the transcript');
    for (const bubble of bubbles) {
      const box = bubble.getBoundingClientRect();
      const mine = bubble.classList.contains('iris-bubble-user');
      const time = bubble.querySelector<HTMLElement>(':scope > .iris-msg-time');
      const scale = Number(getComputedStyle(bubble).getPropertyValue('--iris-text-scale')) || 1;
      const lanePx = time ? MESSAGE_TIME_LANE_REM * remPx * scale : 0;
      const maxBubble = resolveBubbleMaxWidth(first.width, remPx, lanePx);
      if (time) {
        const t = time.getBoundingClientRect();
        if (mine ? t.right > box.left + TOLERANCE : t.left < box.right - TOLERANCE) {
          problems.push('a timestamp overlaps its bubble');
        }
        if (t.left < first.left - TOLERANCE || t.right > first.right + TOLERANCE) {
          problems.push('a timestamp leaves the chat column');
        }
        const middle = (box.top + box.bottom) / 2;
        if (Math.abs((t.top + t.bottom) / 2 - middle) > TOLERANCE) {
          problems.push('a timestamp is not centred on its bubble');
        }
      }
      if (box.width > maxBubble + TOLERANCE) {
        problems.push(`a bubble is ${box.width.toFixed(1)}px, more than its ${maxBubble.toFixed(1)}px share`);
      }
      if (mine && Math.abs(box.right - first.right) > TOLERANCE) {
        problems.push('one of your bubbles does not touch the right edge');
      }
      if (!mine && Math.abs(box.left - first.left) > TOLERANCE) {
        problems.push('an agent bubble does not touch the left edge');
      }
      if (
        bubble.classList.contains('iris-bubble-wide') &&
        Math.abs(box.width - maxBubble) > TOLERANCE
      ) {
        problems.push('a wide bubble does not use the full allowed width');
      }
      if (!['start', 'left'].includes(getComputedStyle(bubble).textAlign)) {
        problems.push('bubble text is not left-aligned');
      }
    }

    return {
      scenario,
      mode: current,
      areaWidth: areaBox.width,
      columnWidth: first.width,
      expectedWidth,
      problems: Array.from(new Set(problems)),
    };
  }

  async function runCheck() {
    verdict = 'running';
    const result: CheckRow[] = [];
    const before = { mode, left, right };
    for (const scenario of SCENARIOS) {
      // Panels never take more than leaves the chat area its smallest checked width, so
      // the same scenarios work in a small window.
      const rowWidth = rowEl?.getBoundingClientRect().width ?? 0;
      const room = Math.max(0, rowWidth - SMALL_AREA);
      left = Math.min(scenario.left, room);
      right = scenario.right >= 0 ? Math.min(scenario.right, room - left) : room - left;
      const scenarioRows: CheckRow[] = [];
      for (const option of CHAT_WIDTH_OPTIONS) {
        mode = option.id;
        await settle();
        scenarioRows.push(measure(scenario.name, option.id));
      }
      if (scenario.right < 0) {
        const widths = new Set(scenarioRows.map((row) => Math.round(row.columnWidth)));
        if (widths.size !== 1) {
          for (const row of scenarioRows) row.problems.push('modes did not converge to one width');
        }
      }
      result.push(...scenarioRows);
    }
    ({ mode, left, right } = before);
    await settle();
    rows = result;
    verdict = result.every((row) => row.problems.length === 0) ? 'pass' : 'fail';
    document.body.dataset.chatWidthCheck = verdict;
    (window as unknown as { __chatWidthCheck?: CheckRow[] }).__chatWidthCheck = result;
  }

  /** The reply bubble of the turn that is streaming: the last reply in the transcript. */
  function streamingBubble(): HTMLElement | null {
    const replies = rowEl?.querySelectorAll<HTMLElement>('.iris-chat-column [data-block="reply"]');
    return replies && replies.length > 0 ? replies[replies.length - 1] : null;
  }

  /** Position and width of every bubble except the streaming one, to detect reflow. */
  function settledBubbles(): string {
    const column = rowEl?.querySelector<HTMLElement>('.iris-chat-column');
    return Array.from(column?.querySelectorAll<HTMLElement>('.iris-bubble') ?? [])
      .filter((el) => el !== streamingBubble())
      .map((el) => `${el.offsetTop}:${el.offsetWidth}`)
      .join(' ');
  }

  async function streamReply() {
    if (streamVerdict === 'running') return;
    streamVerdict = 'running';
    streamDetail = '';
    run = {
      ...createInitialRunState({
        runId: 'run-demo',
        agentId: CHECK_SESSION.agentId,
        sessionId: CHECK_SESSION.id,
        userText: STREAM_USER_TEXT,
      }),
      status: 'running',
    };
    await settle();
    const streamingCard = streamingBubble;
    const widths = new Set<number>();
    const settled = new Set<string>();
    for (const word of STREAM_REPLY.split(/(?<=\s)/)) {
      if (!run) break;
      const content: string = run.content + word;
      run = {
        ...run,
        content,
        parts: [{ kind: 'text', id: 'text-0', text: content, at: run.startedAt }],
      };
      await new Promise((resolve) => setTimeout(resolve, STREAM_WORD_DELAY));
      await settle();
      widths.add(Math.round(streamingCard()?.offsetWidth ?? 0));
      settled.add(settledBubbles());
    }
    if (run) run = { ...run, status: 'completed' };
    await settle();
    widths.add(Math.round(streamingCard()?.offsetWidth ?? 0));
    const problems: string[] = [];
    if (widths.size !== 1) {
      problems.push(`the streaming bubble changed width (${Array.from(widths).join(', ')}px)`);
    }
    if (settled.size !== 1) problems.push('earlier messages moved or changed width');
    streamVerdict = problems.length === 0 ? 'pass' : 'fail';
    streamDetail =
      problems.length === 0
        ? `Streaming bubble stayed ${Array.from(widths)[0]}px wide; earlier messages did not move`
        : problems.join('; ');
    document.body.dataset.streamCheck = streamVerdict;
  }

  function updateLive() {
    const area = rowEl?.querySelector<HTMLElement>('.iris-chat-area');
    const column = area?.querySelector<HTMLElement>('.iris-chat-column');
    liveArea = area?.getBoundingClientRect().width ?? 0;
    liveColumn = column?.getBoundingClientRect().width ?? 0;
  }

  $effect(() => {
    void mode;
    void left;
    void right;
    void settle().then(updateLive);
  });

  onMount(() => {
    window.addEventListener('resize', updateLive);
    const params = new URLSearchParams(window.location.search);
    if (params.has('auto')) {
      // Give the transcript a moment to load its messages before measuring.
      setTimeout(() => void runCheck(), 400);
    }
    if (params.has('stream')) {
      setTimeout(() => void streamReply(), 400);
    }
    return () => window.removeEventListener('resize', updateLive);
  });

  const noop = () => {};
  const noopAsync = async () => {};
</script>

<div class="flex h-screen w-screen flex-col bg-transparent iris-text">
  <header class="iris-topbar flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 text-[11px]">
    <span class="text-xs font-semibold iris-ink">Chat width check</span>

    <div class="flex items-center gap-1" role="group" aria-label="Chat width">
      {#each CHAT_WIDTH_OPTIONS as option (option.id)}
        <button
          type="button"
          class="px-2 py-0.5 {mode === option.id ? 'iris-control-active' : 'iris-control'}"
          onclick={() => (mode = option.id)}
        >
          {option.label}
        </button>
      {/each}
    </div>

    <label class="flex items-center gap-1.5">
      Sidebar {left}px
      <input type="range" min="0" max="700" step="10" bind:value={left} />
    </label>
    <label class="flex items-center gap-1.5">
      Side panel {right}px
      <input type="range" min="0" max="900" step="10" bind:value={right} />
    </label>

    <span class="font-mono iris-muted">
      chat area {liveArea.toFixed(0)}px · column {liveColumn.toFixed(0)}px
    </span>

    <button type="button" class="iris-btn-primary px-2.5 py-0.5" onclick={runCheck}>
      Run check
    </button>
    <button
      type="button"
      class="iris-control px-2.5 py-0.5"
      disabled={streamVerdict === 'running'}
      onclick={streamReply}
    >
      Stream a reply
    </button>
    {#if streamVerdict !== 'idle'}
      <span
        class="rounded-full px-2 py-0.5 font-medium {streamVerdict === 'pass'
          ? 'iris-tint-ok'
          : streamVerdict === 'fail'
            ? 'iris-tint-err'
            : 'iris-tint-info'}"
        data-stream-verdict={streamVerdict}
      >
        {streamVerdict === 'running' ? 'Streaming…' : streamDetail}
      </span>
    {/if}
    {#if verdict !== 'idle'}
      <span
        class="rounded-full px-2 py-0.5 font-medium {verdict === 'pass'
          ? 'iris-tint-ok'
          : verdict === 'fail'
            ? 'iris-tint-err'
            : 'iris-tint-info'}"
        data-verdict={verdict}
      >
        {verdict === 'pass' ? 'All modes pass' : verdict === 'fail' ? 'Problems found' : 'Measuring…'}
      </span>
    {/if}
  </header>

  <!-- Same structure as the app: panels are siblings of the chat area's flex parent. -->
  <div class="flex min-h-0 flex-1" bind:this={rowEl}>
    <aside
      class="iris-sidebar flex shrink-0 items-start overflow-hidden text-[11px] iris-dim"
      style="width: {left}px;"
    >
      <span class="p-3">Stand-in sidebar</span>
    </aside>

    <main class="flex min-h-0 min-w-0 flex-1 flex-col bg-transparent">
      <ChatArea chatWidth={mode}>
        <ChatWorkspace
          session={CHECK_SESSION}
          hostName="host-local"
          activeRun={run}
          historyVersion={0}
          {draft}
          attachments={[]}
          skills={[]}
          loadingSkills={false}
          modelOptions={null}
          loadingModelOptions={false}
          hosts={[]}
          agents={[]}
          projects={[]}
          onSelectAgent={noop}
          onSelectFolder={noop}
          onDraftChange={(text) => (draft = text)}
          onAttachmentsPatch={noop}
          onSend={noopAsync}
          onSteer={noopAsync}
          onStop={noopAsync}
          onApprove={noopAsync}
          onDismissRun={() => {
            run = null;
            streamVerdict = 'idle';
          }}
          onSelectModel={noopAsync}
          onRefreshModels={noop}
          favoriteModels={[]}
          onToggleFavoriteModel={noopAsync}
          onNewSession={noop}
          onForkSession={noopAsync}
          onRenameSession={noopAsync}
        />
      </ChatArea>
    </main>

    <aside
      class="iris-sidebar flex shrink-0 items-start overflow-hidden text-[11px] iris-dim"
      style="width: {right}px;"
    >
      <span class="p-3">Stand-in side panel</span>
    </aside>
  </div>

  {#if rows.length > 0}
    <div class="iris-hairline-t max-h-[38%] shrink-0 overflow-auto px-3 py-2">
      <table class="w-full text-left font-mono text-[10.5px]">
        <thead class="iris-dim">
          <tr>
            <th class="pr-3 font-normal">Scenario</th>
            <th class="pr-3 font-normal">Mode</th>
            <th class="pr-3 font-normal">Chat area</th>
            <th class="pr-3 font-normal">Column</th>
            <th class="pr-3 font-normal">Expected</th>
            <th class="font-normal">Result</th>
          </tr>
        </thead>
        <tbody>
          {#each rows as row (row.scenario + row.mode)}
            <tr>
              <td class="pr-3">{row.scenario}</td>
              <td class="pr-3">{row.mode}</td>
              <td class="pr-3">{row.areaWidth.toFixed(0)}</td>
              <td class="pr-3">{row.columnWidth.toFixed(1)}</td>
              <td class="pr-3">{row.expectedWidth.toFixed(1)}</td>
              <td style="color: var({row.problems.length === 0 ? '--ok-ink' : '--err-ink'});">
                {row.problems.length === 0 ? 'pass' : row.problems.join('; ')}
              </td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</div>

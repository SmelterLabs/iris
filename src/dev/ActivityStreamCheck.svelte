<script lang="ts">
  import { previewModelOptions } from '../lib/preview/fixtures';
  import { tick } from 'svelte';
  import ChatArea from '../lib/components/ChatArea.svelte';
  import ChatWorkspace from '../lib/components/ChatWorkspace.svelte';
  import { CHAT_WIDTH_OPTIONS, type ChatWidthMode } from '../lib/chatWidth';
  import { isRunTerminal } from '../lib/runs';
  import {
    ACTIVITY_DETAIL_OPTIONS,
    ACTIVITY_WINDOW_ROWS,
    type ActivityDetailMode,
  } from '../lib/transcript';
  import type { ActiveRunState } from '../lib/types';
  import { playRun, resetStore, type RunPlayer } from './activityStreamBackend';
  import { CHECK_SESSION, SCENARIOS, scenarioSteps, type ScenarioId } from './activityStreamFixtures';

  /**
   * Activity stream check. The real chat workspace over an invented transcript, with a
   * stand-in gateway that plays scripted runs. Use the buttons to play a run, the chat's
   * own Stop, Steer, Refresh and approval controls while it plays, and "Run check" to
   * verify the structure of the transcript on screen.
   */
  let mode = $state<ActivityDetailMode>('compact');
  let speed = $state(1);
  /** The activity window is capped in rows of text, so check it at more than one size and width. */
  let chatWidth = $state<ChatWidthMode>('comfortable');
  let textSize = $state(100);
  let draft = $state('');
  let activeRun = $state<ActiveRunState | null>(null);
  let historyVersion = $state(0);
  let player: RunPlayer | null = null;
  let problems = $state<string[] | null>(null);

  const running = $derived(activeRun !== null && !isRunTerminal(activeRun.status));

  function start(id: ScenarioId, prompt?: string) {
    if (running) return;
    const scenario = SCENARIOS.find((s) => s.id === id) ?? SCENARIOS[0];
    player = playRun({
      prompt: prompt ?? scenario.prompt,
      steps: scenarioSteps(scenario.id),
      speed,
      onState: (run) => {
        activeRun = run;
      },
      // Like the app: every ended run reloads the transcript from the gateway.
      onEnd: () => {
        historyVersion += 1;
      },
    });
  }

  function reset() {
    player?.stop();
    player = null;
    activeRun = null;
    resetStore();
    historyVersion += 1;
    problems = null;
  }

  /** Like the app: a completed run gives way to its stored turn once history has loaded. */
  function handleHistoryLoaded() {
    if (activeRun && activeRun.status === 'completed' && !activeRun.pendingSteer) {
      activeRun = null;
    }
  }

  /** Structure rules of the transcript, checked against what is on screen right now. */
  async function runCheck() {
    await tick();
    const found: string[] = [];
    const transcript = document.querySelector<HTMLElement>('[data-transcript-scroll]');
    if (!transcript) {
      problems = ['The transcript is not on screen.'];
      return;
    }
    const replies = transcript.querySelectorAll<HTMLElement>('[data-block="reply"]');
    replies.forEach((reply) => {
      if (!reply.querySelector('.iris-md')?.textContent?.trim() && !reply.querySelector('img')) {
        found.push('A reply bubble is empty.');
      }
    });
    transcript.querySelectorAll<HTMLElement>('.iris-activity').forEach((stream) => {
      if (stream.querySelector('.iris-card, .iris-card-subtle, .iris-pill, details')) {
        found.push('An activity stream contains a boxed element.');
      }
      const style = getComputedStyle(stream);
      if (style.backgroundColor !== 'rgba(0, 0, 0, 0)' || style.borderTopWidth !== '0px') {
        found.push('An activity stream has a background or a border.');
      }
      if (stream.closest('.iris-card, .iris-card-user')) {
        found.push('An activity stream sits inside a bubble.');
      }
    });
    if (transcript.querySelector('.iris-card .iris-card, .iris-card details')) {
      found.push('A bubble contains another box.');
    }
    // Every open list, running or finished, is a window capped at a number of rows of the
    // current text size; it scrolls only when its lines do not fit.
    transcript.querySelectorAll<HTMLElement>('.iris-activity-window').forEach((win) => {
      const row = win.querySelector<HTMLElement>('.iris-activity-line')?.getBoundingClientRect().height ?? 0;
      const overflows = win.scrollHeight - win.clientHeight > 1;
      if (row > 0 && win.getBoundingClientRect().height > ACTIVITY_WINDOW_ROWS * row + 1) {
        found.push('An activity window is taller than its cap.');
      }
      if (overflows !== (win.dataset.scrollable === 'true') || overflows !== (win.tabIndex === 0)) {
        found.push('An activity window is marked as scrolling when it does not, or the other way round.');
      }
      if (win.querySelector('pre') && [...win.querySelectorAll('pre')].some((pre) => pre.scrollHeight - pre.clientHeight > 1)) {
        found.push('Expanded details scroll by themselves inside an activity window.');
      }
    });
    // The text of a reasoning step is the one block that scrolls by itself: wrapped, capped
    // in height, and only the step that is still arriving is open without a click.
    transcript.querySelectorAll<HTMLElement>('[data-reasoning-box]').forEach((box) => {
      if (box.scrollWidth - box.clientWidth > 1) found.push('A reasoning block scrolls sideways.');
      const overflows = box.scrollHeight - box.clientHeight > 1;
      if (overflows !== (box.dataset.scrollable === 'true') || overflows !== (box.tabIndex === 0)) {
        found.push('A reasoning block is marked as scrolling when it does not, or the other way round.');
      }
    });
    if (transcript.querySelectorAll('[data-reasoning-box][data-live="true"]').length > 1) {
      found.push('More than one reasoning step is shown as still arriving.');
    }
    transcript.querySelectorAll<HTMLElement>('.iris-activity').forEach((stream) => {
      const lines = stream.querySelectorAll('.iris-activity-item').length;
      if (stream.dataset.open === 'true' && lines > 0 && !stream.querySelector('.iris-activity-window')) {
        found.push('An open activity stream lists its lines outside a capped window.');
      }
    });
    const users = [...transcript.querySelectorAll<HTMLElement>('[data-block="user"]')].map((el) =>
      (el.textContent ?? '').replace(/\s+/g, ' ').trim(),
    );
    users.forEach((text, index) => {
      if (index > 0 && text === users[index - 1]) found.push('The same user message is shown twice in a row.');
    });
    problems = found;
    document.body.dataset.activityStreamCheck = found.length === 0 ? 'pass' : 'fail';
  }

  const noop = () => {};
  const noopAsync = async () => {};
</script>

<div class="flex h-screen w-screen flex-col bg-transparent iris-text">
  <header class="iris-topbar flex shrink-0 flex-wrap items-center gap-x-4 gap-y-1.5 px-3 py-2 text-[11px]">
    <span class="text-xs font-semibold iris-ink">Activity stream check</span>

    <div class="flex items-center gap-1" role="group" aria-label="Activity detail">
      {#each ACTIVITY_DETAIL_OPTIONS as option (option.id)}
        <button
          type="button"
          class="px-2 py-0.5 {mode === option.id ? 'iris-control-active' : 'iris-control'}"
          title={option.description}
          aria-pressed={mode === option.id}
          onclick={() => (mode = option.id)}
        >
          {option.label}
        </button>
      {/each}
    </div>

    <div class="flex flex-wrap items-center gap-1" role="group" aria-label="Scripted runs">
      {#each SCENARIOS as scenario (scenario.id)}
        <button
          type="button"
          class="iris-control px-2 py-0.5 disabled:opacity-40"
          disabled={running}
          onclick={() => start(scenario.id)}
        >
          {scenario.label}
        </button>
      {/each}
    </div>

    <label class="flex items-center gap-1.5">
      Speed
      <select class="iris-control px-1 py-0.5" bind:value={speed}>
        <option value={0.5}>half</option>
        <option value={1}>normal</option>
        <option value={4}>4x</option>
      </select>
    </label>

    <label class="flex items-center gap-1.5">
      Chat width
      <select class="iris-control px-1 py-0.5" bind:value={chatWidth} data-check-control="chat-width">
        {#each CHAT_WIDTH_OPTIONS as option (option.id)}
          <option value={option.id}>{option.label}</option>
        {/each}
      </select>
    </label>

    <label class="flex items-center gap-1.5">
      Text size
      <select class="iris-control px-1 py-0.5" bind:value={textSize} data-check-control="text-size">
        {#each [70, 100, 130, 160, 200] as percent (percent)}
          <option value={percent}>{percent}%</option>
        {/each}
      </select>
    </label>

    <button type="button" class="iris-control px-2 py-0.5" onclick={reset}>Reset</button>
    <button type="button" class="iris-btn-primary px-2.5 py-0.5" onclick={runCheck}>Run check</button>
    {#if problems !== null}
      <span
        class="rounded-full px-2 py-0.5 font-medium {problems.length === 0 ? 'iris-tint-ok' : 'iris-tint-err'}"
        data-verdict={problems.length === 0 ? 'pass' : 'fail'}
      >
        {problems.length === 0 ? 'Structure is correct' : problems.join(' ')}
      </span>
    {/if}
  </header>

  <main class="flex min-h-0 min-w-0 flex-1 flex-col bg-transparent">
    <ChatArea {chatWidth} {textSize}>
      <ChatWorkspace
        session={CHECK_SESSION}
        hostName="host-local"
        {activeRun}
        {historyVersion}
        activityDetail={mode}
        {draft}
        attachments={[]}
        skills={[]}
        loadingSkills={false}
        modelOptions={previewModelOptions()}
        loadingModelOptions={false}
        hosts={[]}
        agents={[]}
        projects={[]}
        onSelectAgent={noop}
        onSelectFolder={noop}
        onDraftChange={(text) => (draft = text)}
        onAttachmentsPatch={noop}
        onSend={async (text) => start('short', text)}
        onSteer={async (text) => player?.steer(text)}
        onStop={async () => player?.stop()}
        onApprove={async () => player?.approve()}
        onDismissRun={() => (activeRun = null)}
        onSelectModel={noopAsync}
        onRefreshModels={noop}
        favoriteModels={[]}
        onToggleFavoriteModel={noopAsync}
        onNewSession={noop}
        onForkSession={noopAsync}
        onRenameSession={noopAsync}
        onHistoryLoaded={handleHistoryLoaded}
      />
    </ChatArea>
  </main>
</div>

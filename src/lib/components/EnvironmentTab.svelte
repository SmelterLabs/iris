<script lang="ts">
  import { untrack } from 'svelte';
  import {
    artifactSessionKey,
    artifacts,
    openInArtifacts,
    shelfFor,
  } from '../artifacts';
  import { menuTarget } from '../contextMenu.svelte';
  import { webPageMenu } from '../contextMenus/files';
  import { describeContextUsage } from '../contextUsage';
  import { changesApi, type ChangesApi } from '../changesIpc';
  import {
    ENVIRONMENT_SECTIONS,
    instructionDocCandidates,
    memoryDocCandidates,
    parseHiddenEnvironmentSections,
    toggleHiddenEnvironmentSection,
    type EnvironmentSectionId,
  } from '../environmentTab';
  import { fileExplorerBackend } from '../fileExplorerIpc';
  import { mediaBasename } from '../inlineMedia';
  import { findGonePins, pinDetails, removePin } from '../projectPins';
  import { createSessionChangesFeed } from '../sessionChangesFeed.svelte';
  import { sessionChangeTotals, sessionRowTag, type SessionChangeRow } from '../sessionChanges';
  import { listBackgroundTasks } from '../ipc';
  import { railRequests } from '../railRequests.svelte';
  import { chatReadMark } from '../runs';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { DASH, formatCompactTokens } from '../statusBar';
  import type { BackgroundTaskList, ProjectPin } from '../types';
  import ContextUsageDetail from './ContextUsageDetail.svelte';
  import RightRailIcon from './RightRailIcon.svelte';
  import SandboxInvite from './SandboxInvite.svelte';

  interface Props extends RightRailTabProps {
    /** Optional overrides for tests. */
    api?: ChangesApi;
    tasksLoader?: typeof listBackgroundTasks;
    listFolder?: typeof fileExplorerBackend.list;
  }

  let {
    active,
    context,
    api = changesApi,
    tasksLoader = listBackgroundTasks,
    listFolder = fileExplorerBackend.list,
  }: Props = $props();

  let viewMode = $state<'overview' | 'usage'>('overview');
  let customizeOpen = $state(false);
  let refreshNonce = $state(0);

  let taskList = $state<BackgroundTaskList | null>(null);

  const session = $derived(context.session);
  const effectiveCwd = $derived(session?.cwd?.trim() || context.projectRoot?.trim() || null);
  const hiddenSections = $derived(parseHiddenEnvironmentSections(context.environmentHiddenSections));
  const isSectionVisible = (id: EnvironmentSectionId) => !hiddenSections.includes(id);

  const instructionDocs = $derived(instructionDocCandidates(effectiveCwd));
  const memoryDocs = $derived(memoryDocCandidates(context.host?.hermesHome, effectiveCwd));

  const contextView = $derived(
    describeContextUsage({
      metrics: context.metrics ?? null,
      lastUsage: context.lastUsage ?? null,
      sessionModel: session?.model ?? null,
    }),
  );

  const sessionShelf = $derived(shelfFor($artifacts, artifactSessionKey(session)));
  const skills = $derived(context.skills ?? []);

  // Consume one-shot requests to jump straight into the Context & Usage drill-down.
  $effect(() => {
    if (!active) return;
    if (railRequests.contextUsage) {
      untrack(() => {
        if (railRequests.takeContextUsage()) {
          viewMode = 'usage';
        }
      });
    }
  });

  // Reset drill-down when no session is open.
  $effect(() => {
    if (!session && viewMode === 'usage') viewMode = 'overview';
  });

  // The same files and figures as `This session` in the Changes tab, read only while shown.
  const wantChanges = $derived(
    active && viewMode === 'overview' && isSectionVisible('modifiedFiles'),
  );
  const feed = createSessionChangesFeed({
    context: () => context,
    active: () => wantChanges,
    wantsHistory: () => true,
    api: () => api,
    rereadWhenShown: true,
  });
  const changedRows = $derived(feed.sessionRows);
  const changedTotals = $derived(sessionChangeTotals(changedRows));

  function refresh() {
    refreshNonce += 1;
    if (wantChanges) void feed.refresh({ forceMessages: true });
  }

  // Lazily load Background Tasks only while active and their section is shown.
  const agentId = $derived(session?.agentId ?? null);
  const sessionId = $derived(session?.id ?? null);
  const localOnly = $derived(Boolean(session?.localOnly));
  const taskReadMark = $derived(chatReadMark(session, context.activeRun));
  const wantTasks = $derived(
    active && viewMode === 'overview' && isSectionVisible('backgroundTasks'),
  );
  $effect(() => {
    void taskReadMark;
    void refreshNonce;

    if (!agentId || !sessionId || localOnly) {
      taskList = null;
      return;
    }

    let cancelled = false;
    if (wantTasks) {
      tasksLoader(agentId, { sessionId, includeExited: true })
        .then((res) => {
          if (!cancelled) taskList = res;
        })
        .catch(() => {
          if (!cancelled) taskList = null;
        });
    }

    return () => {
      cancelled = true;
    };
  });

  // Whether the pinned files are still there, looked up each time the list is shown. The key
  // holds what matters: the session is replaced on every refresh, the pins are not.
  const projectPins = $derived(context.projectPins ?? null);
  const pinKey = $derived(projectPins?.pins.map((pin) => `${pin.id} ${pin.path}`).join('\n') ?? '');
  const wantPins = $derived(active && viewMode === 'overview' && isSectionVisible('pinned'));
  let gonePins = $state.raw<ReadonlySet<string>>(new Set());
  let pinError = $state('');
  $effect(() => {
    void refreshNonce;
    if (!pinKey || !wantPins) return;
    let cancelled = false;
    void findGonePins(untrack(() => projectPins?.pins ?? []), listFolder).then((gone) => {
      if (!cancelled) gonePins = gone;
    });
    return () => {
      cancelled = true;
    };
  });

  function openPin(pin: ProjectPin) {
    if (!session) return;
    openInArtifacts({
      path: pin.path,
      base: null,
      sessionKey: artifactSessionKey(session),
      agentId: pin.agentId,
    });
  }

  async function unpin(pin: ProjectPin) {
    pinError = '';
    try {
      await projectPins?.onChange((all) => removePin(all, pin.id));
    } catch (err) {
      const reason = typeof err === 'string' ? err : err instanceof Error ? err.message : '';
      pinError = `The pin could not be removed. ${reason}`.trim();
    }
  }

  function toggleSection(id: EnvironmentSectionId) {
    const next = toggleHiddenEnvironmentSection(hiddenSections, id);
    context.onEnvironmentHiddenSectionsChange?.(next);
  }

  function showAllSections() {
    context.onEnvironmentHiddenSectionsChange?.([]);
  }

  function openDocInArtifacts(path: string) {
    if (!session) return;
    openInArtifacts({
      path,
      sessionKey: artifactSessionKey(session),
      agentId: session.agentId,
    });
  }

  // A plain value: the context is replaced with every piece of a streaming reply.
  const isLocal = $derived(context.sessionIsLocal !== false);
  /** Right-click on a file. Whether another agent's file is on this computer, the backend decides. */
  const pageMenu = (owner: string, path: string, base: string | null) =>
    webPageMenu({ agentId: owner, path, base, local: owner !== agentId || isLocal });

  function openChangedFile(row: SessionChangeRow) {
    if (!session) return;
    openInArtifacts({
      path: row.openPath,
      base: row.openBase,
      sessionKey: artifactSessionKey(session),
      agentId: session.agentId,
    });
  }

  const gatewayStatusLabel = $derived.by(() => {
    if (context.sessionLink?.mode === 'session' && context.sessionLink.state === 'connected') {
      return 'Session connection · Connected';
    }
    if (context.hostHealth?.online) {
      return `Online · ${Math.round(context.hostHealth.latencyMs)}ms`;
    }
    if (context.hostHealth && !context.hostHealth.online) {
      return 'Offline';
    }
    return context.host?.name ? `${context.host.name} · Connecting` : 'Not connected';
  });

  const gatewayOnline = $derived(
    context.sessionLink?.state === 'connected' || Boolean(context.hostHealth?.online),
  );

  const tasks = $derived(taskList?.supported ? taskList.tasks : []);

  const totalTokensSummary = $derived.by(() => {
    const t = context.metrics?.bridgeAvailable && context.metrics.source !== 'none' ? context.metrics.tokens.total : null;
    if (typeof t === 'number' && t > 0) return `${formatCompactTokens(t)} tok`;
    const u = context.lastUsage;
    const sum = (u?.input_tokens ?? 0) + (u?.output_tokens ?? 0);
    return sum > 0 ? `${formatCompactTokens(sum)} tok` : null;
  });
</script>

{#if viewMode === 'usage' && session}
  <ContextUsageDetail
    {session}
    metrics={context.metrics ?? null}
    lastUsage={context.lastUsage ?? null}
    onBack={() => (viewMode = 'overview')}
  />
{:else}
  <div class="relative flex min-h-0 flex-1 flex-col" data-environment-tab>
    <!-- Header -->
    <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
      <span class="text-xs font-medium iris-ink">Environment</span>
      <div class="relative flex items-center gap-0.5">
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring flex h-6 w-6 items-center justify-center rounded-md iris-dim"
          aria-label="Refresh environment"
          title="Refresh"
          onclick={refresh}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.7" />
            <path d="M13.5 2.5v2.75h-2.75" />
          </svg>
        </button>
        <button
          type="button"
          class="iris-wash-hover iris-focus-ring flex h-6 w-6 items-center justify-center rounded-md {customizeOpen ? 'iris-accent-ink' : 'iris-dim'}"
          aria-label="Customize sections"
          aria-haspopup="menu"
          aria-expanded={customizeOpen}
          title="Customize sections"
          data-customize-sections
          onclick={() => (customizeOpen = !customizeOpen)}
        >
          <svg width="13" height="13" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
            <circle cx="8" cy="3.25" r="1.25" />
            <circle cx="8" cy="8" r="1.25" />
            <circle cx="8" cy="12.75" r="1.25" />
          </svg>
        </button>

        {#if customizeOpen}
          <div
            class="iris-float absolute right-0 top-7 z-30 w-52 rounded-xl p-2 text-xs compact:top-full compact:max-h-[calc(100dvh-11rem)] compact:overflow-y-auto"
            role="menu"
            aria-label="Customize environment sections"
            data-customize-popover
          >
            <div class="mb-1 flex items-center justify-between px-1.5 py-0.5">
              <span class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Sections</span>
              {#if hiddenSections.length > 0}
                <button
                  type="button"
                  class="text-scaled-[10.5px] iris-accent-ink hover:underline"
                  onclick={showAllSections}
                >
                  Show all
                </button>
              {/if}
            </div>
            {#each ENVIRONMENT_SECTIONS.filter((s) => s.id !== 'sandbox' || context.offerSandbox) as section (section.id)}
              {@const checked = isSectionVisible(section.id)}
              <label
                class="iris-wash-hover flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-scaled-[11.5px] iris-text"
                data-section-toggle={section.id}
              >
                <input
                  type="checkbox"
                  {checked}
                  onchange={() => toggleSection(section.id)}
                  class="accent-[var(--accent)]"
                />
                <span>{section.label}</span>
              </label>
            {/each}
          </div>
        {/if}
      </div>
    </div>

    {#if !session}
      <div class="flex flex-1 flex-col items-center justify-center gap-2 p-6 text-center">
        <p class="text-xs font-medium iris-ink">No session selected</p>
        <p class="max-w-[16rem] text-scaled-[11px] leading-relaxed iris-dim">
          Select a conversation to inspect its gateway environment, context usage, skills and files.
        </p>
      </div>
    {:else}
      <div class="flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
        {#if isSectionVisible('environment')}
          <section class="iris-card space-y-2 p-3" data-env-section="environment">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Environment</h3>
              <span class="inline-flex items-center gap-1.5 text-scaled-[11px] {gatewayOnline ? 'iris-ok-ink' : 'iris-dim'}">
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  style="background: {gatewayOnline ? 'var(--ok)' : 'var(--text-dim)'};"
                  aria-hidden="true"
                ></span>
                <span>{gatewayStatusLabel}</span>
              </span>
            </div>

            <div class="flex items-center justify-between gap-2 text-scaled-[11px]">
              <span class="iris-dim">Project folder</span>
              <span class="max-w-[68%] truncate font-mono iris-ink" title={effectiveCwd ?? undefined}>
                {effectiveCwd ?? 'None'}
              </span>
            </div>

            {#if instructionDocs.length > 0}
              <div class="flex items-center justify-between gap-2 pt-0.5 text-scaled-[11px]">
                <span class="iris-dim">Instructions</span>
                <div class="flex flex-wrap justify-end gap-1">
                  {#each instructionDocs as doc (doc.name)}
                    <button
                      type="button"
                      class="iris-pill iris-focus-ring px-2 py-0.5 font-mono text-scaled-[10.5px] iris-text"
                      data-env-doc={doc.name}
                      onclick={() => openDocInArtifacts(doc.path)}
                    >
                      {doc.name}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}

            {#if memoryDocs.length > 0}
              <div class="flex items-center justify-between gap-2 text-scaled-[11px]">
                <span class="iris-dim">Memory</span>
                <div class="flex flex-wrap justify-end gap-1">
                  {#each memoryDocs as doc (doc.name)}
                    <button
                      type="button"
                      class="iris-pill iris-focus-ring px-2 py-0.5 font-mono text-scaled-[10.5px] iris-text"
                      data-env-doc={doc.name}
                      onclick={() => openDocInArtifacts(doc.path)}
                    >
                      {doc.name}
                    </button>
                  {/each}
                </div>
              </div>
            {/if}
          </section>
        {/if}

        {#if context.offerSandbox && isSectionVisible('sandbox')}
          <SandboxInvite onSetup={() => context.openRailTab?.('browser')} />
        {/if}

        {#if projectPins && isSectionVisible('pinned')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="pinned">
            <div class="flex items-center justify-between gap-2">
              <h3 class="min-w-0 truncate text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">
                Pinned in {projectPins.project.name}
              </h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-scaled-[10px] iris-muted">{projectPins.pins.length}</span>
            </div>
            {#if projectPins.pins.length === 0}
              <p class="text-scaled-[11px] iris-dim">Pin a document in Artifacts to keep it here for every chat in this project.</p>
            {:else}
              <div class="space-y-0.5">
                {#each projectPins.pins as pin (pin.id)}
                  {@const name = mediaBasename(pin.path)}
                  {@const gone = gonePins.has(pin.id)}
                  <div class="flex items-center gap-1" data-env-pin={pin.path}>
                    <button
                      type="button"
                      class="iris-wash-hover iris-focus-ring min-w-0 flex-1 rounded-md px-1.5 py-1 text-left text-scaled-[11px]"
                      title={pin.path}
                      onclick={() => openPin(pin)}
                      use:menuTarget={pageMenu(pin.agentId, pin.path, null)}
                    >
                      <span class="flex items-center justify-between gap-2">
                        <span class="truncate {gone ? 'iris-muted' : 'iris-text'}">{name}</span>
                        <span class="max-w-[55%] shrink-0 truncate text-scaled-[10px] iris-dim">
                          {pinDetails(pin, projectPins.agents)}
                        </span>
                      </span>
                      {#if gone}
                        <span class="block text-scaled-[10.5px] iris-warn-ink">
                          File not found. It was moved, renamed or deleted.
                        </span>
                      {/if}
                    </button>
                    <button
                      type="button"
                      class="iris-wash-hover iris-focus-ring flex h-5 w-5 shrink-0 items-center justify-center rounded-md iris-dim pointer-coarse:h-8 pointer-coarse:w-8"
                      aria-label="Unpin {name}"
                      title="Unpin. The file stays where it is."
                      onclick={() => unpin(pin)}
                    >
                      <RightRailIcon name="close" class="h-2.5 w-2.5" />
                    </button>
                  </div>
                {/each}
              </div>
            {/if}
            {#if pinError}
              <p class="text-scaled-[11px] iris-text" role="alert">{pinError}</p>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('connectors')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="connectors">
            <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Connectors &amp; MCP</h3>
            <div class="flex items-center justify-between gap-2 text-scaled-[11px]">
              <span class="iris-dim">Transport</span>
              <span class="iris-ink">
                {context.sessionLink?.mode === 'session' ? 'Native session link' : 'HTTP API'}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 text-scaled-[11px]">
              <span class="iris-dim">Gateway bridge</span>
              <span class={context.metrics?.bridgeAvailable ? 'iris-ok-ink' : 'iris-dim'}>
                {context.metrics?.bridgeAvailable ? 'Connected' : 'Optional / absent'}
              </span>
            </div>
          </section>
        {/if}

        {#if isSectionVisible('contextUsage')}
          <section data-env-section="contextUsage">
            <button
              type="button"
              class="iris-card iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 p-3 text-left"
              data-env-context-usage
              onclick={() => (viewMode = 'usage')}
            >
              <div class="min-w-0 space-y-0.5">
                <div class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">
                  Context &amp; Usage
                </div>
                <div class="truncate text-scaled-[11.5px] iris-ink">
                  {contextView.summary}{totalTokensSummary ? ` · ${totalTokensSummary}` : ''}
                </div>
              </div>
              <svg
                width="14"
                height="14"
                viewBox="0 0 16 16"
                fill="none"
                stroke="currentColor"
                stroke-width="1.5"
                stroke-linecap="round"
                stroke-linejoin="round"
                class="shrink-0 iris-dim"
                aria-hidden="true"
              >
                <path d="M6 3.5 10.5 8 6 12.5" />
              </svg>
            </button>
          </section>
        {/if}

        {#if isSectionVisible('skills')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="skills">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Skills Used</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-scaled-[10px] iris-muted">{skills.length}</span>
            </div>
            {#if skills.length === 0}
              <p class="text-scaled-[11px] iris-dim">No skills reported for this agent.</p>
            {:else}
              <div class="flex flex-wrap gap-1">
                {#each skills.slice(0, 8) as skill (skill.name)}
                  <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10.5px] iris-muted" title={skill.description ?? undefined}>
                    /{skill.name}
                  </span>
                {/each}
                {#if skills.length > 8}
                  <span class="px-1 py-0.5 text-scaled-[10.5px] iris-dim">+{skills.length - 8} more</span>
                {/if}
              </div>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('modifiedFiles')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="modifiedFiles">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Changed in this chat</h3>
              <div class="flex items-center gap-1.5 font-mono text-scaled-[10px]">
                {#if changedTotals.hasCounts}
                  <span class="iris-ok-ink">+{changedTotals.added}</span>
                  <span class="iris-err-ink">−{changedTotals.deleted}</span>
                {/if}
                <span class="iris-pill px-1.5 py-0.2 iris-muted">{changedRows.length}</span>
              </div>
            </div>
            {#if changedRows.length === 0}
              <p class="text-scaled-[11px] iris-dim">
                {!feed.sessionHistoryKnown && (feed.loading || feed.backfillLoading)
                  ? 'Reading the changes…'
                  : 'No files changed in this chat.'}
              </p>
            {:else}
              <div class="space-y-0.5">
                {#each changedRows.slice(0, 8) as row (row.path)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-scaled-[11px]"
                    data-env-changed-file={row.path}
                    onclick={() => openChangedFile(row)}
                    use:menuTarget={row.action === 'deleted' || row.gitFile?.kind === 'deleted'
                      ? null
                      : pageMenu(agentId ?? '', row.openPath, row.openBase)}
                  >
                    <span class="truncate font-mono iris-text" title={row.path}>{row.path}</span>
                    <span class="shrink-0 font-mono text-scaled-[10px] iris-dim">
                      {#if !row.inProgress && row.gitFile && (row.gitFile.added !== null || row.gitFile.deleted !== null)}
                        +{row.gitFile.added ?? 0}/−{row.gitFile.deleted ?? 0}
                      {:else}
                        {sessionRowTag(row) || row.gitFile?.kind}
                      {/if}
                    </span>
                  </button>
                {/each}
                {#if changedRows.length > 8}
                  <button
                    type="button"
                    class="px-1.5 py-0.5 text-scaled-[10.5px] iris-accent-ink hover:underline"
                    data-env-changed-all
                    onclick={() => {
                      railRequests.showSessionChanges();
                      context.openRailTab?.('changes');
                    }}
                  >
                    View all {changedRows.length} in Changes
                  </button>
                {/if}
              </div>
            {/if}
            {#if feed.historyTruncated}
              <p class="text-scaled-[11px] iris-dim">
                Only the most recent {feed.maxScannedMessagesLabel} messages were checked.
              </p>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('outputs')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="outputs">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Outputs</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-scaled-[10px] iris-muted">{sessionShelf.items.length}</span>
            </div>
            {#if sessionShelf.items.length === 0}
              <p class="text-scaled-[11px] iris-dim">Opened artifacts and generated files will appear here.</p>
            {:else}
              <div class="space-y-0.5">
                {#each sessionShelf.items as item (item.id)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-scaled-[11px]"
                    onclick={() => openDocInArtifacts(item.path)}
                    use:menuTarget={pageMenu(item.agentId, item.path, item.base)}
                  >
                    <span class="truncate font-mono iris-text">{item.name}</span>
                    <span class="shrink-0 text-scaled-[10px] iris-dim">{item.format.label}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('backgroundTasks')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="backgroundTasks">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-scaled-[10.5px] font-semibold uppercase tracking-wider iris-dim">Background Tasks</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-scaled-[10px] iris-muted">{tasks.length}</span>
            </div>
            {#if tasks.length === 0}
              <p class="text-scaled-[11px] iris-dim">No background tasks for this chat.</p>
            {:else}
              <div class="space-y-0.5">
                {#each tasks.slice(0, 6) as task (`${task.hostId}:${task.id}`)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-scaled-[11px]"
                    onclick={() => {
                      railRequests.showTask({
                        agentId: task.agentId,
                        sessionId: session.id,
                        hostId: task.hostId,
                        key: task.id,
                      });
                      context.openRailTab?.('agents');
                    }}
                  >
                    <span class="truncate font-mono iris-text">{task.command}</span>
                    <span class="shrink-0 text-scaled-[10px] iris-dim">{task.status || DASH}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </section>
        {/if}
      </div>
    {/if}
  </div>
{/if}

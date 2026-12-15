<script lang="ts">
  import { untrack } from 'svelte';
  import {
    artifactSessionKey,
    artifacts,
    openInArtifacts,
    shelfFor,
  } from '../artifacts';
  import { describeContextUsage } from '../contextUsage';
  import { changesApi, type ChangesApi } from '../changesIpc';
  import type { SessionChanges } from '../changes';
  import {
    ENVIRONMENT_SECTIONS,
    instructionDocCandidates,
    memoryDocCandidates,
    parseHiddenEnvironmentSections,
    toggleHiddenEnvironmentSection,
    type EnvironmentSectionId,
  } from '../environmentTab';
  import { listBackgroundTasks } from '../ipc';
  import { railRequests } from '../railRequests.svelte';
  import type { RightRailTabProps } from '../rightRailTabs';
  import { DASH, formatCompactTokens } from '../statusBar';
  import type { BackgroundTaskList } from '../types';
  import ContextUsageDetail from './ContextUsageDetail.svelte';

  interface Props extends RightRailTabProps {
    /** Optional overrides for tests. */
    changesLoader?: ChangesApi['loadChanges'];
    tasksLoader?: typeof listBackgroundTasks;
  }

  let {
    active,
    context,
    changesLoader = changesApi.loadChanges,
    tasksLoader = listBackgroundTasks,
  }: Props = $props();

  let viewMode = $state<'overview' | 'usage'>('overview');
  let customizeOpen = $state(false);
  let refreshNonce = $state(0);

  let changes = $state<SessionChanges | null>(null);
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

  // Lazily load Modified Files and Background Tasks only while active and their sections are shown.
  $effect(() => {
    const s = session;
    const cwd = effectiveCwd;
    const wantChanges = active && viewMode === 'overview' && isSectionVisible('modifiedFiles');
    const wantTasks = active && viewMode === 'overview' && isSectionVisible('backgroundTasks');
    void refreshNonce;

    if (!s) {
      changes = null;
      taskList = null;
      return;
    }

    let cancelled = false;
    if (wantChanges && cwd) {
      changesLoader(s.agentId, cwd)
        .then((res) => {
          if (!cancelled) changes = res;
        })
        .catch(() => {
          if (!cancelled) changes = null;
        });
    } else if (!cwd) {
      changes = null;
    }

    if (wantTasks && !s.localOnly) {
      tasksLoader(s.agentId, { sessionId: s.id, includeExited: true })
        .then((res) => {
          if (!cancelled) taskList = res;
        })
        .catch(() => {
          if (!cancelled) taskList = null;
        });
    } else if (s.localOnly) {
      taskList = null;
    }

    return () => {
      cancelled = true;
    };
  });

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

  function openChangedFile(path: string) {
    if (!session || !changes?.root) {
      context.openRailTab?.('changes');
      return;
    }
    const root = changes.root.replace(/[\\/]+$/, '');
    const sep = root.includes('\\') && !root.includes('/') ? '\\' : '/';
    const fullPath = `${root}${sep}${path.replace(/^[/\\]+/, '')}`;
    openInArtifacts({
      path: fullPath,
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

  const modifiedFiles = $derived(changes?.status === 'ok' ? changes.files : []);
  const diffAdded = $derived(
    modifiedFiles.reduce((sum, f) => sum + (f.added ?? 0), 0),
  );
  const diffDeleted = $derived(
    modifiedFiles.reduce((sum, f) => sum + (f.deleted ?? 0), 0),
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
          onclick={() => (refreshNonce += 1)}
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
            class="iris-float absolute right-0 top-7 z-30 w-52 rounded-xl p-2 text-xs"
            role="menu"
            aria-label="Customize environment sections"
            data-customize-popover
          >
            <div class="mb-1 flex items-center justify-between px-1.5 py-0.5">
              <span class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Sections</span>
              {#if hiddenSections.length > 0}
                <button
                  type="button"
                  class="text-[10.5px] iris-accent-ink hover:underline"
                  onclick={showAllSections}
                >
                  Show all
                </button>
              {/if}
            </div>
            {#each ENVIRONMENT_SECTIONS as section (section.id)}
              {@const checked = isSectionVisible(section.id)}
              <label
                class="iris-wash-hover flex cursor-pointer items-center gap-2 rounded-md px-1.5 py-1 text-[11.5px] iris-text"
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
        <p class="max-w-[16rem] text-[11px] leading-relaxed iris-dim">
          Select a conversation to inspect its gateway environment, context usage, skills and files.
        </p>
      </div>
    {:else}
      <div class="flex-1 space-y-2.5 overflow-y-auto p-3 text-xs">
        {#if isSectionVisible('environment')}
          <section class="iris-card space-y-2 p-3" data-env-section="environment">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Environment</h3>
              <span class="inline-flex items-center gap-1.5 text-[11px] {gatewayOnline ? 'iris-ok-ink' : 'iris-dim'}">
                <span
                  class="h-1.5 w-1.5 rounded-full"
                  style="background: {gatewayOnline ? 'var(--ok)' : 'var(--text-dim)'};"
                  aria-hidden="true"
                ></span>
                <span>{gatewayStatusLabel}</span>
              </span>
            </div>

            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="iris-dim">Project folder</span>
              <span class="max-w-[68%] truncate font-mono iris-ink" title={effectiveCwd ?? undefined}>
                {effectiveCwd ?? 'None'}
              </span>
            </div>

            {#if instructionDocs.length > 0}
              <div class="flex items-center justify-between gap-2 pt-0.5 text-[11px]">
                <span class="iris-dim">Instructions</span>
                <div class="flex flex-wrap justify-end gap-1">
                  {#each instructionDocs as doc (doc.name)}
                    <button
                      type="button"
                      class="iris-pill iris-focus-ring px-2 py-0.5 font-mono text-[10.5px] iris-text"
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
              <div class="flex items-center justify-between gap-2 text-[11px]">
                <span class="iris-dim">Memory</span>
                <div class="flex flex-wrap justify-end gap-1">
                  {#each memoryDocs as doc (doc.name)}
                    <button
                      type="button"
                      class="iris-pill iris-focus-ring px-2 py-0.5 font-mono text-[10.5px] iris-text"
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

        {#if isSectionVisible('connectors')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="connectors">
            <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Connectors &amp; MCP</h3>
            <div class="flex items-center justify-between gap-2 text-[11px]">
              <span class="iris-dim">Transport</span>
              <span class="iris-ink">
                {context.sessionLink?.mode === 'session' ? 'Native session link' : 'HTTP API'}
              </span>
            </div>
            <div class="flex items-center justify-between gap-2 text-[11px]">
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
                <div class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">
                  Context &amp; Usage
                </div>
                <div class="truncate text-[11.5px] iris-ink">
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
              <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Skills Used</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-[10px] iris-muted">{skills.length}</span>
            </div>
            {#if skills.length === 0}
              <p class="text-[11px] iris-dim">No skills reported for this agent.</p>
            {:else}
              <div class="flex flex-wrap gap-1">
                {#each skills.slice(0, 8) as skill (skill.name)}
                  <span class="iris-pill px-2 py-0.5 font-mono text-[10.5px] iris-muted" title={skill.description ?? undefined}>
                    /{skill.name}
                  </span>
                {/each}
                {#if skills.length > 8}
                  <span class="px-1 py-0.5 text-[10.5px] iris-dim">+{skills.length - 8} more</span>
                {/if}
              </div>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('modifiedFiles')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="modifiedFiles">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Modified Files</h3>
              <div class="flex items-center gap-1.5 font-mono text-[10px]">
                {#if diffAdded > 0 || diffDeleted > 0}
                  <span class="iris-ok-ink">+{diffAdded}</span>
                  <span class="iris-err-ink">-{diffDeleted}</span>
                {/if}
                <span class="iris-pill px-1.5 py-0.2 iris-muted">{modifiedFiles.length}</span>
              </div>
            </div>
            {#if modifiedFiles.length === 0}
              <p class="text-[11px] iris-dim">
                {effectiveCwd ? 'No uncommitted changes detected.' : 'No project folder attached.'}
              </p>
            {:else}
              <div class="space-y-0.5">
                {#each modifiedFiles.slice(0, 8) as file (file.path)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[11px]"
                    onclick={() => openChangedFile(file.path)}
                  >
                    <span class="truncate font-mono iris-text" title={file.path}>{file.path}</span>
                    <span class="shrink-0 font-mono text-[10px] iris-dim">
                      {file.added !== null || file.deleted !== null
                        ? `+${file.added ?? 0}/-${file.deleted ?? 0}`
                        : file.kind}
                    </span>
                  </button>
                {/each}
                {#if modifiedFiles.length > 8}
                  <button
                    type="button"
                    class="px-1.5 py-0.5 text-[10.5px] iris-accent-ink hover:underline"
                    onclick={() => context.openRailTab?.('changes')}
                  >
                    View all {modifiedFiles.length} in Changes
                  </button>
                {/if}
              </div>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('outputs')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="outputs">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Outputs</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-[10px] iris-muted">{sessionShelf.items.length}</span>
            </div>
            {#if sessionShelf.items.length === 0}
              <p class="text-[11px] iris-dim">Opened artifacts and generated files will appear here.</p>
            {:else}
              <div class="space-y-0.5">
                {#each sessionShelf.items as item (item.id)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[11px]"
                    onclick={() => openDocInArtifacts(item.path)}
                  >
                    <span class="truncate font-mono iris-text">{item.name}</span>
                    <span class="shrink-0 text-[10px] iris-dim">{item.format.label}</span>
                  </button>
                {/each}
              </div>
            {/if}
          </section>
        {/if}

        {#if isSectionVisible('backgroundTasks')}
          <section class="iris-card space-y-1.5 p-3" data-env-section="backgroundTasks">
            <div class="flex items-center justify-between gap-2">
              <h3 class="text-[10.5px] font-semibold uppercase tracking-wider iris-dim">Background Tasks</h3>
              <span class="iris-pill px-1.5 py-0.2 font-mono text-[10px] iris-muted">{tasks.length}</span>
            </div>
            {#if tasks.length === 0}
              <p class="text-[11px] iris-dim">No background tasks for this chat.</p>
            {:else}
              <div class="space-y-0.5">
                {#each tasks.slice(0, 6) as task (`${task.hostId}:${task.id}`)}
                  <button
                    type="button"
                    class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 rounded-md px-1.5 py-1 text-left text-[11px]"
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
                    <span class="shrink-0 text-[10px] iris-dim">{task.status || DASH}</span>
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

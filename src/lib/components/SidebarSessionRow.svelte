<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import { menuTarget, type MenuEntry } from '../contextMenu.svelte';
  import { matchesShortcut } from '../shortcuts';
  import { modelDisplayName } from '../modelDisplay';
  import { resolveSessionIndicator } from '../sessionStatus';
  import { UNASSIGNED_GROUP_KEY, formatRelativeTime, getProjectBadgeInfo } from '../sessions';
  import type { SessionDensity, SessionSummary } from '../types';
  import ModelLabel from './ModelLabel.svelte';
  import SessionStatusSymbol from './SessionStatusSymbol.svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  interface Props {
    session: SessionSummary;
    selected: boolean;
    busy: boolean;
    density: SessionDensity;
    /** Show the agent on the detail line; off when the group header already names it. */
    showAgent: boolean;
    /** Show the project on the detail line; off when the group header already names it. */
    showProject: boolean;
    /** A cross-project folder always needs the source, even at compact density. */
    inFolder?: boolean;
    externalApproval?: boolean;
    /** True for older HTTP-API chats on an agent that now uses native gateway sessions. */
    olderApiChat?: boolean;
    /** Background tasks of the session still going (running or paused). */
    backgroundTasks?: number;
    renaming: boolean;
    /** Disambiguator for the model label, when another model in the list reads the same. */
    modelTag?: string | null;
    onSelect: () => void;
    onPinToggle: () => void;
    /** The session's actions, shown on a right-click of the row. */
    menu?: (() => MenuEntry[]) | null;
    /** Open the session's action menu at a window position (the row's actions button). */
    onOpenMenu: (at: { x: number; y: number }, viaKeyboard: boolean) => void;
    onCommitRename: (title: string) => void;
    onCancelRename: () => void;
    /** Called once the row is on screen while its session still has no name of its own. */
    onNeedsTitle?: ((session: SessionSummary) => void) | null;
  }

  let {
    session,
    selected,
    busy,
    density,
    showAgent,
    showProject,
    inFolder = false,
    externalApproval = false,
    olderApiChat = false,
    backgroundTasks = 0,
    renaming,
    modelTag = null,
    onSelect,
    onPinToggle,
    menu = null,
    onOpenMenu,
    onCommitRename,
    onCancelRename,
    onNeedsTitle = null,
  }: Props = $props();

  let rowEl = $state<HTMLElement | null>(null);

  // A session without a name asks for one only when its row is actually seen, so a long list
  // of old sessions is named as it is scrolled through and never all at once.
  // The effect depends on this flag alone, so the observer is not rebuilt each time the
  // session's other details (message count, last activity) change.
  const wantsTitle = $derived(Boolean(session.titleWanted));

  $effect(() => {
    if (!wantsTitle || !onNeedsTitle || !rowEl) return;
    if (typeof IntersectionObserver === 'undefined') return;
    const notify = onNeedsTitle;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) {
        observer.disconnect();
        notify(session);
      }
    });
    observer.observe(rowEl);
    return () => observer.disconnect();
  });

  let renameDraft = $state('');
  let renameSettled = false;

  $effect(() => {
    if (renaming) {
      // The placeholder is not a name to start editing from.
      renameDraft = session.titlePending ? '' : session.title;
      renameSettled = false;
    }
  });

  const modelName = $derived(
    session.model ? modelDisplayName(session.model, { provider: session.provider }) : null,
  );
  const projectBadge = $derived(getProjectBadgeInfo(session));
  // A session without a project carries the name "Unassigned" (or none at all).
  const hasProject = $derived.by(() => {
    const key = (session.projectName ?? '').trim().toLowerCase();
    return key !== '' && key !== UNASSIGNED_GROUP_KEY;
  });
  /** The detail line names the project: asked for, and the session has one. */
  const projectShown = $derived(showProject && (hasProject || inFolder));
  const comfortable = $derived(density === 'comfortable');

  const indicator = $derived(resolveSessionIndicator(
    externalApproval ? { ...session, status: 'needs_approval' } : session,
  ));

  const tasksLabel = $derived(
    backgroundTasks > 0
      ? `${backgroundTasks} background task${backgroundTasks === 1 ? '' : 's'} running`
      : null,
  );

  // Title, then the status in words, then the details.
  const tooltip = $derived(
    [
      session.titlePending ? 'Naming this session…' : session.title,
      indicator.label,
      tasksLabel,
      [
        session.agentName,
        projectBadge.label,
        session.gitBranch,
        modelName,
        olderApiChat ? 'Older HTTP-API chat' : null,
      ]
        .filter(Boolean)
        .join(' · '),
    ]
      .filter(Boolean)
      .join('\n'),
  );

  function handleClick(e: MouseEvent) {
    // Shift-click pins or unpins without opening the session.
    if (e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      onPinToggle();
      return;
    }
    onSelect();
  }

  function openMenuFromButton(e: MouseEvent) {
    e.stopPropagation();
    const rect = (e.currentTarget as HTMLElement).getBoundingClientRect();
    // `detail` is 0 when the click came from the keyboard.
    onOpenMenu({ x: rect.left, y: rect.bottom + 4 }, e.detail === 0);
  }

  function settleRename(save: boolean) {
    if (renameSettled) return;
    renameSettled = true;
    if (save) onCommitRename(renameDraft);
    else onCancelRename();
  }
</script>

{#snippet lead()}
  <SessionStatusSymbol symbol={indicator.symbol} label={indicator.label} />
{/snippet}

{#snippet agentDetail()}
  {#if showAgent}
    <!-- Beside a project the two share the line and shrink together; alone, the agent keeps
         its name up to a cap. -->
    <span
      class="iris-agent-name inline-flex min-w-0 items-center gap-1 {projectShown ? 'shrink' : 'max-w-[45%] shrink-0'}"
      style={agentColorStyle(session.agentColor)}
      data-detail="agent"
    >
      <span class="iris-agent-dot size-1 shrink-0 rounded-full"></span>
      <span class="truncate">{session.agentName}</span>
    </span>
  {/if}
{/snippet}

{#snippet placeDetail()}
  {#if projectShown || projectBadge.inferred || session.gitBranch}
    <span
      class="min-w-0 {projectShown ? 'inline-flex shrink items-center gap-1' : 'flex-1 truncate'}"
      data-detail="project"
    >
      {#if projectShown}
        <SidebarIcon name="folder" size={10} />
      {/if}
      <span class={projectShown ? 'min-w-0 truncate' : 'contents'}>
        {#if projectShown}
          <span title={projectBadge.tooltip}>{projectBadge.name}</span>
        {/if}
        {#if projectBadge.inferred}
          <span class="italic" title={projectBadge.tooltip}>
            {projectShown ? '(inferred)' : 'inferred'}
          </span>
        {/if}
        {#if session.gitBranch}
          <span class="font-mono">
            {projectShown || projectBadge.inferred ? '· ' : ''}{session.gitBranch}
          </span>
        {/if}
      </span>
    </span>
  {/if}
{/snippet}

{#snippet details()}
  {#if comfortable || inFolder}
    <span class="mt-0.5 flex min-w-0 items-center gap-1 text-scaled-[10px] leading-[1.35] iris-dim">
      <!-- The project leads the line when it is shown; without one the agent starts it. -->
      {#if projectShown}
        {@render placeDetail()}
        {@render agentDetail()}
      {:else}
        {@render agentDetail()}
        {@render placeDetail()}
      {/if}
      {#if olderApiChat}
        <span
          class="shrink-0 rounded px-1 text-scaled-[9px] italic iris-dim"
          style="border: 1px dashed var(--glass-hairline-strong);"
          title="Older HTTP-API chat. Still opens and accepts messages."
          data-detail="older-chat"
        >
          older
        </span>
      {/if}
      {#if session.model}
        <span class="ml-auto max-w-[50%] shrink-0 {inFolder ? 'hidden @[16rem]:flex' : 'flex'}">
          <ModelLabel
            model={session.model}
            provider={session.provider}
            size="dense"
            tag={modelTag}
          />
        </span>
      {/if}
    </span>
  {/if}
{/snippet}

<div
  class="group/row relative grid grid-cols-[minmax(0,1fr)_auto] items-stretch pr-1.5 pointer-coarse:pr-0 {comfortable
    ? 'min-h-11'
    : 'min-h-6.5'} {selected ? 'iris-row-selected' : 'iris-row'} {busy ? 'opacity-50' : ''}"
  role="presentation"
  bind:this={rowEl}
  data-session-row
  use:menuTarget={menu && !renaming ? { label: 'Session actions', exclusive: true, items: menu } : null}
>
  {#if renaming}
    <div class="flex min-w-0 items-center gap-1.5 py-0.5 pl-2 pr-1.5">
      {@render lead()}
      <span class="min-w-0 flex-1 {inFolder ? '@container' : ''}">
        <!-- svelte-ignore a11y_autofocus -->
        <input
          autofocus
          bind:value={renameDraft}
          aria-label="Session title"
          class="iris-input block w-full px-1.5 py-0.5 text-xs"
          onblur={() => settleRename(true)}
          onkeydown={(e) => {
            if (matchesShortcut(e, 'sidebar.commitRename')) settleRename(true);
            if (matchesShortcut(e, 'sidebar.cancelRename')) {
              e.stopPropagation();
              settleRename(false);
            }
          }}
        />
        {@render details()}
      </span>
    </div>
  {:else}
    <button
      type="button"
      class="iris-focus-ring flex min-w-0 cursor-pointer items-center gap-1.5 rounded-[inherit] py-0.5 pl-2 pr-1.5 text-left"
      title={tooltip}
      aria-current={selected ? 'true' : undefined}
      onclick={handleClick}
    >
      {@render lead()}
      <span class="min-w-0 flex-1 {inFolder ? '@container' : ''}">
        <span
          class="block truncate text-scaled-[13px] leading-[1.35] {session.unread
            ? 'font-semibold iris-ink'
            : selected
              ? 'font-medium iris-ink'
              : 'iris-text'} {session.titlePending
            ? 'title-naming'
            : indicator.sweep
              ? 'title-sweep'
              : ''}"
          data-step-motion
          data-unread={session.unread ? 'true' : undefined}
          data-title-state={session.titlePending
            ? 'naming'
            : session.titleProvisional
              ? 'provisional'
              : undefined}
        >
          {#if session.titlePending}
            <span class="sr-only">Naming this session</span>
            <span aria-hidden="true">{session.title}</span>
          {:else}
            {session.title}
          {/if}
        </span>
        {@render details()}
      </span>
    </button>
  {/if}

  <!-- The age and the actions button share one slot: hover or keyboard focus swaps them,
       so the row's width never changes. -->
  <div class="relative flex min-w-5 shrink-0 items-center justify-end gap-1">
    {#if tasksLabel}
      <!-- Stays visible when hover swaps the age for the actions button. -->
      <span
        class="iris-row-tasks inline-flex items-center"
        role="img"
        aria-label={tasksLabel}
        title={tasksLabel}
        data-session-tasks={backgroundTasks}
        data-step-motion
      >
        <SidebarIcon name="terminal" size={11} />
      </span>
    {/if}
    <span
      class="{tasksLabel ? 'inline-block min-w-5 text-right' : ''} whitespace-nowrap text-scaled-[10px] leading-none iris-dim transition-opacity group-hover/row:opacity-0 group-has-[:focus-visible]/row:opacity-0 pointer-coarse:!opacity-100"
    >
      {formatRelativeTime(session.updatedAt)}
    </span>
    <button
      type="button"
      class="iris-focus-ring iris-wash-hover absolute right-0 grid size-5 place-items-center rounded iris-dim opacity-0 focus-visible:opacity-100 group-hover/row:opacity-100 pointer-coarse:static pointer-coarse:size-[44px] pointer-coarse:opacity-100"
      aria-label="Session actions"
      aria-haspopup="menu"
      title="Session actions"
      onclick={openMenuFromButton}
    >
      <SidebarIcon name="kebab" />
    </button>
  </div>
</div>

<style>
  /* A working session's title: a soft light band sweeps back and forth across the text.
     Only the paint changes, so the row's layout is the same with and without it. */
  .title-sweep {
    background-image: linear-gradient(
      90deg,
      currentColor 0%,
      currentColor 38%,
      var(--status-sweep) 47%,
      var(--info) 50%,
      var(--status-sweep) 53%,
      currentColor 62%,
      currentColor 100%
    );
    background-size: 300% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    -webkit-text-fill-color: transparent;
    animation: title-sweep 2.2s ease-in-out infinite alternate;
  }

  @keyframes title-sweep {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: 0% 0;
    }
  }

  /* A session whose name is being written: a quiet, dimmed placeholder that breathes. */
  .title-naming {
    color: var(--text-dim, currentColor);
    font-style: italic;
    font-weight: 400;
    animation: title-naming 1.6s ease-in-out infinite alternate;
  }

  @keyframes title-naming {
    from {
      opacity: 0.45;
    }
    to {
      opacity: 0.9;
    }
  }

  /* A session with a background task going: a small command prompt that breathes softly. */
  .iris-row-tasks {
    color: var(--info);
    animation: row-tasks 2.4s ease-in-out infinite alternate;
  }

  @keyframes row-tasks {
    from {
      opacity: 0.5;
    }
    to {
      opacity: 0.95;
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .iris-row-tasks {
      animation: none;
      opacity: 0.8;
    }
    .title-sweep {
      background-image: none;
      -webkit-text-fill-color: currentColor;
      animation: none;
    }
    .title-naming {
      animation: none;
      opacity: 0.7;
    }
  }
</style>

<script lang="ts">
  import { untrack } from 'svelte';
  import { folderName, type FolderHost, type FolderVerdict } from '../projectFolder';
  import {
    FOLDER_FIXED_NOTE,
    FOLDER_REQUESTED_LABEL,
    FOLDER_REQUESTED_NOTE,
    NO_FOLDER_LABEL,
    sameFolder,
    type FolderChoice,
    type SessionFolderView,
  } from '../sessionSetup';
  import { findMatchingProject } from '../sessions';
  import type { ProjectConfig } from '../types';
  import FolderChooser from './FolderChooser.svelte';
  import SetupPopover from './SetupPopover.svelte';
  import SidebarIcon from './SidebarIcon.svelte';

  /**
   * The session's project folder, beside the composer. Until the first message is sent it
   * opens a chooser: the agent's default (or no folder), the configured projects, folders of
   * recent sessions, and any other folder through the shared folder chooser. A gateway has no
   * way to move an existing session to another folder, so once the session exists the control
   * names the folder and explains on hover why it is fixed.
   */
  interface Props {
    /** What the control shows for the session's folder. */
    view: SessionFolderView;
    /** The folder that will be sent with the first message; null for none. */
    cwd: string | null;
    /** True while the folder was not chosen and follows the agent's default. */
    folderAuto: boolean;
    /** False once the session exists: the folder is shown as fixed. */
    editable: boolean;
    /** The host the session's agent runs on, where another folder is looked for. */
    host: FolderHost | null;
    agentName: string;
    /** The agent's default folder, if it has one. */
    agentDefault: string | null;
    projects: ProjectConfig[];
    /** Folders of recent sessions on this host that are not a project's own folder. */
    recentFolders: FolderChoice[];
    triggerClass: string;
    triggerOpenClass: string;
    fixedClass: string;
    /** Element that takes focus when the chooser closes; the trigger when not given. */
    focusOnClose?: (() => HTMLElement | null) | null;
    /** `null` hands the folder back to the agent's default (or to no folder). */
    onSelect: (path: string | null) => void;
  }

  let {
    view,
    cwd,
    folderAuto,
    editable,
    host,
    agentName,
    agentDefault,
    projects,
    recentFolders,
    triggerClass,
    triggerOpenClass,
    fixedClass,
    focusOnClose = null,
    onSelect,
  }: Props = $props();

  let open = $state(false);
  let triggerEl = $state<HTMLButtonElement | null>(null);
  /** The folder in the "another folder" chooser. */
  let customPath = $state('');
  /** The folder that chooser opened with, which is already in use and so is not refused. */
  let customBaseline = $state<string | null>(null);
  /** A folder picked in the chooser that is waiting for its check before it is applied. */
  let awaitingCheck: { path: string; checking: boolean } | null = null;

  const chevron = $derived(open ? '▾' : '▴');
  const defaultName = $derived(
    agentDefault ? (findMatchingProject(agentDefault, projects)?.name ?? folderName(agentDefault)) : null,
  );
  const listed = $derived(
    (path: string | null) =>
      projects.some((p) => sameFolder(p.path, path)) ||
      recentFolders.some((r) => sameFolder(r.path, path)),
  );

  // A session that came into existence while the chooser was open can no longer change.
  $effect(() => {
    if (!editable) open = false;
  });

  // The chooser for another folder starts from the session's folder when that is one the
  // lists above do not offer. Re-evaluates cleanly if the user switches agents/hosts on a draft.
  const hostId = $derived(host?.id ?? null);
  $effect(() => {
    void hostId;
    if (!open) return;
    untrack(() => {
      const other = cwd && !folderAuto && !listed(cwd) ? cwd : '';
      customPath = other;
      customBaseline = other || null;
      awaitingCheck = null;
    });
  });

  const isRequested = $derived(view.hasFolder && view.certainty === 'requested');

  function folderTriggerClass(base: string): string {
    if (!isRequested) return base;
    return `${base.replace(/\bmax-w-40\b/g, 'max-w-[22rem]')} overflow-hidden`;
  }

  function close(restoreFocus: boolean) {
    open = false;
    if (restoreFocus) (focusOnClose ? focusOnClose() : triggerEl)?.focus();
  }

  function pick(path: string | null) {
    const unchanged = path === null ? folderAuto : !folderAuto && sameFolder(path, cwd);
    if (!unchanged) onSelect(path);
    close(true);
  }

  /**
   * A folder picked in the chooser is used once its check has come back in its favour. A
   * folder that is refused stays in the chooser with the reason, and the session keeps the
   * folder it had.
   */
  function handleVerdict(verdict: FolderVerdict) {
    if (!awaitingCheck || !sameFolder(awaitingCheck.path, customPath)) return;
    if (verdict.state === 'checking') {
      awaitingCheck.checking = true;
      return;
    }
    // A verdict that arrives before the check started still belongs to the folder before.
    if (!awaitingCheck.checking) return;
    const path = awaitingCheck.path;
    awaitingCheck = null;
    if (verdict.canUse) pick(path);
  }
</script>

{#snippet row(name: string, path: string | null, hint: string | null, selected: boolean, kind: string)}
  <div class={selected ? 'iris-row-selected' : 'iris-row'}>
    <button
      type="button"
      data-nav
      data-current={selected}
      data-folder-row={kind}
      aria-pressed={selected}
      class="flex w-full min-w-0 items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left iris-focus-ring focus:outline-none"
      onclick={() => pick(kind === 'default' ? null : path)}
    >
      <span class="min-w-0">
        <span class="block truncate text-scaled-[11.5px] {selected ? 'iris-ink' : 'iris-text'}">{name}</span>
        {#if path}
          <span class="block truncate font-mono text-scaled-[10px] iris-dim" title={path}>{path}</span>
        {:else if hint}
          <span class="block truncate text-scaled-[10px] iris-dim">{hint}</span>
        {/if}
      </span>
      {#if selected}
        <span class="shrink-0 text-scaled-[10px] iris-accent-ink">selected</span>
      {/if}
    </button>
  </div>
{/snippet}

{#snippet heading(text: string)}
  <div class="px-1.5 pb-0.5 pt-1.5 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
    {text}
  </div>
{/snippet}

{#if editable}
  <button
    bind:this={triggerEl}
    type="button"
    class={folderTriggerClass(open ? triggerOpenClass : triggerClass)}
    aria-haspopup="dialog"
    aria-expanded={open}
    aria-label="Project folder: {view.label}{isRequested ? ` (${FOLDER_REQUESTED_LABEL})` : ''}. Change folder"
    title={isRequested
      ? `${view.path ? `${view.path}\n` : ''}${FOLDER_REQUESTED_NOTE}`
      : (view.path ?? 'Choose the folder this session works in')}
    data-session-folder
    data-has-folder={view.hasFolder}
    data-folder-certainty={view.certainty}
    onclick={() => (open ? close(false) : (open = true))}
  >
    <SidebarIcon name="folder" size={12} class="shrink-0 iris-dim" />
    <span class="min-w-0 truncate {view.hasFolder ? '' : 'iris-dim'}">{view.label}</span>
    {#if isRequested}
      <span
        class="min-w-0 truncate whitespace-nowrap rounded-full px-1.5 py-0.25 text-scaled-[9.5px] leading-tight italic iris-muted"
        style="border: 1px dashed var(--glass-hairline-strong);"
        data-folder-requested-badge
      >
        {FOLDER_REQUESTED_LABEL}
      </span>
    {/if}
    <span class="shrink-0 text-scaled-[9px] iris-dim" aria-hidden="true">{chevron}</span>
  </button>

  <SetupPopover
    {open}
    anchor={triggerEl}
    title="Project folder"
    note={isRequested
      ? `Requested for ${agentName} on an HTTP host. ${FOLDER_REQUESTED_NOTE}`
      : `Where ${agentName} works in this session. It can be changed until the first message is sent.`}
    onClose={close}
  >
    {#if agentDefault}
      {@render row(`Agent default: ${defaultName}`, agentDefault, null, folderAuto, 'default')}
    {:else}
      {@render row(NO_FOLDER_LABEL, null, 'Start the session without a working folder.', folderAuto, 'default')}
    {/if}

    {#if projects.length > 0}
      <section aria-label="Projects">
        {@render heading('Projects')}
        <div class="space-y-0.5">
          {#each projects as project (project.id)}
            {@render row(project.name, project.path, null, !folderAuto && sameFolder(project.path, cwd), 'project')}
          {/each}
        </div>
      </section>
    {/if}

    {#if recentFolders.length > 0}
      <section aria-label="Recent folders">
        {@render heading('Recent folders')}
        <div class="space-y-0.5">
          {#each recentFolders as recent (recent.path)}
            {@render row(recent.name, recent.path, null, !folderAuto && sameFolder(recent.path, cwd), 'recent')}
          {/each}
        </div>
      </section>
    {/if}

    {#snippet footer()}
      <!-- Under the list, not at its end: browsing stays one click away with many projects. -->
      <section aria-label="Another folder">
        <div class="pb-1 pt-1 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
          Another folder
        </div>
        <FolderChooser
          {host}
          bind:path={customPath}
          idPrefix="iris-session-folder"
          baseline={customBaseline}
          emptyText="Browse for a folder"
          pickerTitle="Choose the session folder"
          onChange={(folder) => {
            awaitingCheck = folder.trim() ? { path: folder, checking: false } : null;
          }}
          onVerdict={handleVerdict}
        />
      </section>
    {/snippet}
  </SetupPopover>
{:else if isRequested}
  <span
    class={folderTriggerClass(fixedClass)}
    title="{view.path ? `${view.path}\n` : ''}{FOLDER_REQUESTED_NOTE}"
    data-session-folder
    data-fixed
    data-has-folder={view.hasFolder}
    data-folder-certainty="requested"
  >
    <SidebarIcon name="folder" size={12} class="shrink-0 iris-dim" />
    <span class="min-w-0 truncate">{view.label}</span>
    <span
      class="min-w-0 truncate whitespace-nowrap rounded-full px-1.5 py-0.25 text-scaled-[9.5px] leading-tight italic iris-muted"
      style="border: 1px dashed var(--glass-hairline-strong);"
      data-folder-requested-badge
    >
      {FOLDER_REQUESTED_LABEL}
    </span>
    <span class="sr-only">Project folder of this session: {FOLDER_REQUESTED_LABEL}. {FOLDER_REQUESTED_NOTE}</span>
  </span>
{:else}
  <span
    class={fixedClass}
    title="{view.path ? `${view.path}\n` : ''}{FOLDER_FIXED_NOTE}"
    data-session-folder
    data-fixed
    data-has-folder={view.hasFolder}
    data-folder-certainty={view.certainty}
  >
    <SidebarIcon name="folder" size={12} class="iris-dim" />
    <span class="min-w-0 truncate {view.hasFolder ? '' : 'iris-dim'}">{view.label}</span>
    <SidebarIcon name="lock" size={10} class="iris-dim" />
    <span class="sr-only">Project folder of this session. {FOLDER_FIXED_NOTE}</span>
  </span>
{/if}

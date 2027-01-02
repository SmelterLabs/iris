<script lang="ts">
  import { agentColorStyle } from '../agentColor';
  import { onDestroy, tick, untrack } from 'svelte';
  import { flip } from 'svelte/animate';
  import { confirmDialog, quoteSubject } from '../confirmDialog.svelte';
  import { viewport } from '../compactViewport.svelte';
  import { menuTarget, openContextMenu, type MenuEntry } from '../contextMenu.svelte';
  import { copyText } from '../contextMenus/clipboard';
  import { agentChipMenuItems, projectMenuItems, sessionLink, sessionMenuItems } from '../contextMenus/sidebar';
  import { agentsUsingProject, parseCommandError, validateProjectForm } from '../settings/workspace';
  import { matchesShortcut, shortcutLabel } from '../shortcuts';
  import {
    DEFAULT_SESSION_VIEW,
    UNASSIGNED_GROUP_KEY,
    applyProjectOrder,
    arrangeGroups,
    filterSessions,
    holdGroupOrder,
    insertionSlot,
    isReorderableProjectKey,
    isSessionViewCustomized,
    organizeSessions,
    parseProjectOrderMode,
    previewSessions,
    projectOrderAfterMove,
    resolveProjectPathForGroup,
    seedProjectOrder,
    sessionNeedsUser,
  } from '../sessions';
  import {
    agentFilterForHost,
    agentOrderAfterMove,
    applyAgentOrder,
    layoutAgentChips,
    validAgentFilter,
  } from '../hostFilter';
  import { labelModelIds } from '../modelDisplay';
  import { sessionKeyOf as sessionKey } from '../pendingSessions';
  import { hiddenSessionTest, unconfiguredFolders } from '../hiddenProjects';
  import { deriveSmartFolders } from '../smartFolders';
  import {
    sessionTaskCount,
    setSessionTurnsRunning,
    watchSessionTasks,
  } from '../sessionTaskActivity.svelte';
  import type { SidebarSubagentSummary } from '../sidebarActivity';
  import { collapsedGroupId, setCollapsedGroups, toggleCollapsedGroup } from '../sidebarLayout';
  import {
    VIRTUAL_THRESHOLD,
    buildFlatLayout,
    computeFlatWindow,
    computeUniformWindow,
    estimateSidebarHeights,
    flattenSessionGroups,
    scrollTopForFlatIndex,
    scrollTopForUniformIndex,
    shouldUpdateScrollWindow,
  } from '../sidebarWindow';
  import { textScaleStyle } from '../textZoom';
  import { pullToRefresh } from '../pullToRefresh';
  import { agentChipLabel, countUnreadByAgent, formatUnreadCount } from '../unread';
  import type { NewSessionTrigger } from '../quickSession';
  import OfflineBanner from './OfflineBanner.svelte';
  import OverflowRow from './OverflowRow.svelte';
  import SidebarIcon from './SidebarIcon.svelte';
  import SessionStatusSymbol from './SessionStatusSymbol.svelte';
  import SidebarSessionRow from './SidebarSessionRow.svelte';
  import SidebarViewMenu from './SidebarViewMenu.svelte';
  import type {
    AgentConfig,
    AgentFetchError,
    GroupByDial,
    HiddenProject,
    HostConfig,
    OrderByDial,
    OrderDirection,
    ProjectConfig,
    ProjectOrderMode,
    SessionDensity,
    SessionGroup,
    SessionSummary,
    SmartFolderRule,
  } from '../types';

  interface Props {
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    sessions: SessionSummary[];
    smartFolders?: SmartFolderRule[];
    onToggleSmartFolder?: (id: string) => void;
    hasExternalApproval?: (session: SessionSummary) => boolean;
    isOlderApiChat?: (session: SessionSummary) => boolean;
    /** Active sub-agents running for a session, for the row's trailing indicator. */
    subagentSummary?: (session: SessionSummary) => SidebarSubagentSummary | null;
    errors: AgentFetchError[];
    loading: boolean;
    selectedSessionKey: string | null;
    hostFilter: string | null;
    /** The agent chip selected when the sidebar is created; read once. Null is All agents. */
    initialAgentFilter?: string | null;
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
    /** Text size of the sidebar in percent (see `textZoom.ts`). */
    textSize?: number;
    projectOrder: string[];
    /** How project groups are ordered. Left out, it follows from whether an order is saved. */
    projectOrderMode?: ProjectOrderMode;
    /** Remembered collapsed groups, each as `<groupBy>:<group key>`. */
    collapsedGroups: string[];
    onCollapsedGroupsChange: (next: string[]) => void;
    /** Open the search over the window, which also reads messages, with these words. */
    onSearchMessages?: (query: string) => void;
    onSelectSession: (session: SessionSummary) => void;
    /** Start a new session for what the action was taken on (`quickSession.ts`). */
    onNewSession: (trigger?: NewSessionTrigger) => void;
    /** Open the "New project" dialog. */
    onAddProject: () => void;
    /** Show this project group: uncollapsed, in view and marked. `seq` changes per request. */
    revealProject?: { key: string; seq: number } | null;
    /** Ensure a deep-linked session is not hidden behind an agent chip, search, or archived filter. */
    revealSession?: { seq: number; agentId: string; archived?: boolean } | null;
    /** A folder from the file manager is being dragged over the Projects section. */
    folderDropHover?: boolean;
    /**
     * Reload hosts and sessions. A returned promise settles when the attempt is over; for hosts
     * that were already offline only with `waitForAway`.
     */
    onRefresh: (waitForAway?: boolean) => void | Promise<void>;
    onReloadTranscript?: (session: SessionSummary) => void;
    loadingHistory?: boolean;
    onHostFilterChange: (hostId: string | null) => void;
    onAgentFilterChange?: (agentId: string | null) => void;
    onDialsChange: (next: {
      groupBy: GroupByDial;
      orderBy: OrderByDial;
      orderDirection: OrderDirection;
      density: SessionDensity;
    }) => void;
    /** The saved manual order changed, or (with `mode`) the project order mode did. */
    onProjectOrderChange: (order: string[], mode?: ProjectOrderMode) => void;
    /** The saved order of the agent chips, as agent ids; empty is the configured order. */
    agentOrder?: string[];
    /** Save a new chip order (empty: back to the configured order). Absent: chips cannot be moved. */
    onAgentOrderChange?: ((order: string[]) => void) | null;
    onPinToggle: (session: SessionSummary) => Promise<void>;
    /** Mark the session as unread, or as read when it is unread. No menu item without it. */
    onUnreadToggle?: ((session: SessionSummary) => void) | null;
    onRename: (session: SessionSummary, title: string) => Promise<void>;
    /** Write a new name for the session from its conversation so far. */
    onRegenerateTitle?: ((session: SessionSummary) => Promise<void>) | null;
    /** Whether the session's gateway can write names; the menu item is disabled otherwise. */
    canRegenerateTitle?: (session: SessionSummary) => boolean;
    /** A session without a name of its own came on screen. */
    onTitleWanted?: ((session: SessionSummary) => void) | null;
    onFork: (session: SessionSummary) => Promise<void>;
    onArchiveToggle: (session: SessionSummary) => Promise<void>;
    onDelete: (session: SessionSummary) => Promise<void>;
    /** Open Settings on one section; the agent chips' menu offers it when given. */
    onOpenSettings?: ((sectionId: string) => void) | null;
    /** Open one agent's page directly in Settings → Agents (on Models, Voice, or Details). */
    onOpenAgentSettings?: ((agentId: string, tab: 'models' | 'voice' | 'details') => void) | null;
    /** Save a new name for a project. Rejects with the reason when it cannot. */
    onRenameProject?: ((project: ProjectConfig, name: string) => Promise<void>) | null;
    /** Open the project's editor, where its folder is chosen. */
    onChangeProjectFolder?: ((project: ProjectConfig) => void) | null;
    /** Show the project's folder in the Files tab of the right rail. */
    onOpenProjectInFiles?: ((project: ProjectConfig) => void) | null;
    /** Why a folder cannot be shown in the Files tab right now; null when it can. */
    projectFilesBlocked?: string | null;
    /**
     * Remove a project from Iris. Its folder and its sessions stay. `others` are folders of the
     * same name listed under its heading, which leave the list with it.
     */
    onRemoveProject?: ((project: ProjectConfig, others: HiddenProject[]) => Promise<void>) | null;
    /** Folders the project-grouped list leaves out. */
    hiddenProjects?: HiddenProject[];
    /** Take folders that are no configured project out of the project-grouped list. */
    onHideProjects?: ((folders: HiddenProject[]) => Promise<void>) | null;
    /** Open the consolidated Needs attention overlay (even when count is 0 or 1). */
    onOpenNeedsAttention?: ((anchor: HTMLElement | null) => void) | null;
    /** Total items currently waiting or failed, for the quiet Needs attention badge. */
    needsAttentionCount?: number;
    /** True when approval coverage is incomplete or hosts cannot be verified. */
    needsAttentionWarning?: boolean;
    /** Whether the Needs attention overlay is currently open. */
    needsAttentionOpen?: boolean;
  }

  let {
    hosts,
    agents,
    projects,
    sessions,
    smartFolders = [],
    onToggleSmartFolder,
    hasExternalApproval = () => false,
    isOlderApiChat = () => false,
    subagentSummary = () => null,
    errors,
    loading,
    selectedSessionKey,
    hostFilter,
    initialAgentFilter = null,
    groupBy,
    orderBy,
    orderDirection,
    density,
    textSize = 100,
    projectOrder,
    projectOrderMode: projectOrderModeProp,
    collapsedGroups,
    onCollapsedGroupsChange,
    onSearchMessages,
    onSelectSession,
    onNewSession,
    onAddProject,
    revealProject = null,
    revealSession = null,
    folderDropHover = false,
    onRefresh,
    onReloadTranscript,
    loadingHistory = false,
    onHostFilterChange,
    onAgentFilterChange,
    onDialsChange,
    onProjectOrderChange,
    agentOrder = [],
    onAgentOrderChange = null,
    onPinToggle,
    onUnreadToggle = null,
    onRename,
    onRegenerateTitle = null,
    canRegenerateTitle = () => true,
    onTitleWanted = null,
    onFork,
    onArchiveToggle,
    onDelete,
    onOpenSettings = null,
    onOpenAgentSettings = null,
    onRenameProject = null,
    onChangeProjectFolder = null,
    onOpenProjectInFiles = null,
    projectFilesBlocked = null,
    onRemoveProject = null,
    hiddenProjects = [],
    onHideProjects = null,
    onOpenNeedsAttention = null,
    needsAttentionCount = 0,
    needsAttentionWarning = false,
    needsAttentionOpen = false,
  }: Props = $props();

  // Rows mark sessions with a background task going. The list of tasks is read for every
  // agent at once, and polled only while a turn or a task is running.
  $effect(() => untrack(watchSessionTasks));
  const anyTurnRunning = $derived(sessions.some((s) => s.status === 'running'));
  $effect(() => {
    const running = anyTurnRunning;
    untrack(() => setSessionTurnsRunning(running));
  });

  // Identifiers under which the two section headers remember their collapsed state.
  const PINNED_SECTION_ID = 'section:pinned';
  const SESSIONS_SECTION_ID = 'section:sessions';

  let agentFilter = $state<string | null>(untrack(() => initialAgentFilter));
  let prevHostFilter: string | null = null;
  // A change of host selects an agent of that host (the one already selected when it is on
  // the host, else the host's first); All hosts shows every agent.
  $effect(() => {
    if (hostFilter === prevHostFilter) return;
    prevHostFilter = hostFilter;
    agentFilter = untrack(() =>
      agentFilterForHost(agentFilter, hostFilter, applyAgentOrder(agents, agentOrder)),
    );
  });
  // An agent that no longer has a chip (removed, or moved to another host) is not filtered
  // by any more, so the list never stays empty behind a chip that is not on screen.
  $effect(() => {
    const valid = validAgentFilter(agentFilter, visibleAgents);
    if (valid !== agentFilter) agentFilter = valid;
  });
  $effect(() => {
    onAgentFilterChange?.(agentFilter);
  });
  let search = $state('');
  let showArchived = $state(false);
  let hideAutomated = $state(true);
  let showOtherProjects = $state(false);
  $effect(() => {
    if (!agentFilter || groupBy !== 'project') showOtherProjects = false;
  });

  /** The project group marked after it was added or jumped to; cleared by picking a session. */
  let selectedProjectKey = $state<string | null>(null);
  let lastRevealSeq = -1;
  let lastRevealSessionSeq = -1;

  let expandedGroups = $state<Record<string, boolean>>({});
  // The same session may have several rows. Only the one that opened the menu edits.
  let renaming = $state<{ key: string; folderId?: string } | null>(null);
  let busyKey = $state<string | null>(null);

  // The chips in display order: by host, each host introduced by its name, in the All
  // hosts view of several hosts; one row otherwise. Inside a host they follow the saved
  // chip order, then the configured order.
  const chipLayout = $derived(layoutAgentChips(agents, hosts, hostFilter, agentOrder));
  const visibleAgents = $derived(chipLayout.groups.flatMap((g) => g.agents));

  // Two different model ids never read the same in the list: the ids in use are labelled
  // together, and a row gets a tag only when its name would otherwise match another id's.
  const modelLabels = $derived(
    labelModelIds([...new Set(sessions.map((s) => s.model).filter((m): m is string => !!m))]),
  );

  // Unread session counts per agent across the active host and view filters, intentionally
  // ignoring agentFilter and search so unread activity on other agents stays visible.
  // Sessions held in a separate Smart Folder count on that folder's header instead.
  const unreadCounts = $derived(
    countUnreadByAgent(sessions, {
      hostId: hostFilter,
      showArchived,
      hideAutomated,
      smartFolders,
    }),
  );

  const eligible = $derived(
    filterSessions(sessions, {
      hostId: hostFilter,
      agentId: agentFilter,
      showArchived,
      hideAutomated,
    }),
  );

  const searching = $derived(search.trim().length > 0);

  const sort = $derived({ orderBy, direction: orderDirection });
  const view = $derived(deriveSmartFolders(eligible, smartFolders, sort));
  const searchResults = $derived(filterSessions(view.search, { search, showArchived, hideAutomated }));

  // Only the project-grouped list leaves hidden folders out: search, Pinned, Smart Folders
  // and the other groupings still show their sessions.
  const listed = $derived.by(() => {
    if (groupBy !== 'project') return view.regular;
    const isHidden = hiddenSessionTest(hiddenProjects, projects, agents);
    return view.regular.filter((s) => !isHidden(s));
  });

  const projectOrderMode = $derived(
    projectOrderModeProp ?? parseProjectOrderMode(null, projectOrder),
  );

  // Project groups can be reordered whenever they are on screen. With an agent selected
  // the list is partial; the projects it hides keep their place in the saved order
  // (`reorderProjectKeys`). A search shows a flat list with no groups to move.
  const reorderEnabled = $derived(groupBy === 'project' && !searching);

  // Groups in the order the current view asks for.
  const orderedGroups = $derived(
    groupBy === 'project' && projectOrderMode === 'manual'
      ? applyProjectOrder(automaticGroups(), projectOrder)
      : automaticGroups(),
  );

  // ---- Most recent first: the list holds still while it is in use ----
  //
  // A project rises when one of its sessions is updated. That must not move rows under
  // the pointer or under keyboard focus, so while the pointer is over the sidebar, a
  // control in it is focused from the keyboard, or a drag is under way, the groups keep
  // the order they had; the new order is applied when all of that has ended.
  let pointerInside = $state(false);
  let focusInside = $state(false);
  // The project group being dragged. `slot` is the insertion position among
  // reorderableKeys (0 = before the first group, reorderableKeys.length = after the last).
  let drag = $state<{ key: string; slot: number } | null>(null);
  let heldKeys = $state<string[] | null>(null);

  // Focus that a mouse click left on a row does not count: the list would otherwise stay
  // frozen until something outside the sidebar is clicked.
  function isKeyboardFocus(target: EventTarget | null): boolean {
    if (!(target instanceof Element)) return false;
    try {
      return target.matches(':focus-visible');
    } catch {
      return true;
    }
  }

  const holdOrder = $derived(
    groupBy === 'project' &&
      projectOrderMode === 'recent' &&
      !searching &&
      (pointerInside || focusInside || drag !== null),
  );

  const groups = $derived.by(() => {
    if (!holdOrder || !heldKeys) return orderedGroups;
    return arrangeGroups(
      orderedGroups,
      holdGroupOrder(
        heldKeys,
        orderedGroups.map((g) => g.key),
      ),
    );
  });

  // Remember the order on screen when a hold starts, take in groups that appear during
  // it, and forget it when the hold ends.
  $effect(() => {
    if (!holdOrder) {
      if (untrack(() => heldKeys) !== null) heldKeys = null;
      return;
    }
    const keys = orderedGroups.map((g) => g.key);
    const previous = untrack(() => heldKeys);
    const next = holdGroupOrder(previous ?? keys, keys);
    if (!previous || next.join('\n') !== previous.join('\n')) heldKeys = next;
  });

  // Configured projects with no matching sessions while an agent filter is active.
  // Tucked into a collapsed drawer at the bottom so filtered views stay uncluttered while
  // configured projects remain discoverable and one click away for starting a new session.
  const otherProjectGroups = $derived.by<SessionGroup[]>(() => {
    if (groupBy !== 'project' || !agentFilter) return [];
    const shownKeys = new Set(groups.map((g) => g.key));
    const hidden = projects
      .filter((p) => !shownKeys.has(p.name.trim().toLowerCase()))
      .map((p) => ({
        key: p.name.trim().toLowerCase(),
        label: p.name,
        sessions: [] as SessionSummary[],
      }));
    return hidden.length > 0 ? applyProjectOrder(hidden, projectOrder) : [];
  });

  // Keys of the project groups that can be moved, in displayed order (excludes Unassigned).
  const reorderableKeys = $derived(
    reorderEnabled ? groups.map((g) => g.key).filter(isReorderableProjectKey) : [],
  );

  function automaticGroups(): SessionGroup[] {
    const base = organizeSessions(listed, {
      groupBy,
      orderBy,
      direction: orderDirection,
    });

    // When grouped by Project with no agent filter, every configured project folder is
    // listed, even one with no sessions yet.
    if (groupBy === 'project' && !agentFilter) {
      const existingKeys = new Set(base.map((g) => g.key));
      const extras = projects
        .filter((p) => !existingKeys.has(p.name.trim().toLowerCase()))
        .map((p) => ({
          key: p.name.trim().toLowerCase(),
          label: p.name,
          sessions: [] as SessionSummary[],
        }));
      if (extras.length > 0) {
        // Insert empty configured projects right before "Unassigned"
        const unassignedIdx = base.findIndex((g) => g.key === 'unassigned');
        if (unassignedIdx >= 0) {
          return [...base.slice(0, unassignedIdx), ...extras, ...base.slice(unassignedIdx)];
        }
        return [...base, ...extras];
      }
    }
    return base;
  }

  // ---- Drag-to-reorder project groups (pointer events; no HTML5 drag and drop) ----

  const DRAG_THRESHOLD_PX = 5;
  /** How long a group takes to slide to its new place; none under reduced motion. */
  const GROUP_MOVE_MS = 180;

  function groupMoveDuration(): number {
    const reduced =
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    return reduced ? 0 : GROUP_MOVE_MS;
  }
  const AUTOSCROLL_EDGE_PX = 44;
  const AUTOSCROLL_MAX_STEP_PX = 16;

  let scrollEl = $state<HTMLDivElement | null>(null);
  let reorderAnnouncement = $state('');
  let endActiveDrag: (() => void) | null = null;

  // One-line note shown for a few seconds: a move changed the project order mode, a link was copied.
  const ORDER_NOTICE_MS = 5000;
  let orderNotice = $state('');
  let orderNoticeTimer: ReturnType<typeof setTimeout> | null = null;

  function showOrderNotice(text: string) {
    orderNotice = text;
    if (orderNoticeTimer) clearTimeout(orderNoticeTimer);
    orderNoticeTimer = setTimeout(() => {
      orderNotice = '';
      orderNoticeTimer = null;
    }, ORDER_NOTICE_MS);
  }

  function commitMove(key: string, label: string, toIndex: number): boolean {
    const keys = reorderableKeys;
    const from = keys.indexOf(key);
    if (from < 0 || toIndex < 0 || toIndex >= keys.length || toIndex === from) return false;
    const next = projectOrderAfterMove(
      projectOrderMode,
      projectOrder,
      keys,
      key,
      toIndex,
      allProjectKeys,
    );
    const moved = `${label} moved to position ${toIndex + 1} of ${keys.length}.`;
    if (projectOrderMode === 'manual') {
      onProjectOrderChange(next);
      reorderAnnouncement = moved;
    } else {
      // Moving a project by hand turns the order on screen into the manual order.
      onProjectOrderChange(next, 'manual');
      reorderAnnouncement = `${moved} Project order is now Manual.`;
      showOrderNotice('Project order is now Manual');
    }
    return true;
  }

  // Every project that can be placed, in automatic order, whatever host, agent or search
  // narrows the list to. A first manual order is built from it, so a project that is
  // hidden at that moment still gets a place and does not drift once it is shown again.
  const allProjectKeys = $derived.by(() => {
    if (groupBy !== 'project') return [];
    const regular = hostFilter || agentFilter
      ? deriveSmartFolders(
          filterSessions(sessions, { showArchived, hideAutomated }), smartFolders, sort,
        ).regular
      : view.regular;
    const keys = organizeSessions(regular, {
      groupBy: 'project',
      orderBy,
      direction: orderDirection,
    }).map((g) => g.key);
    const known = new Set(keys);
    for (const p of projects) {
      const key = p.name.trim().toLowerCase();
      if (!known.has(key)) keys.push(key);
    }
    return keys.filter(isReorderableProjectKey);
  });

  /** The order on screen, completed with the projects the current view hides. */
  function firstManualOrder(): string[] {
    return seedProjectOrder(
      allProjectKeys,
      searching ? [] : groups.map((g) => g.key).filter(isReorderableProjectKey),
    );
  }

  // Manual with nothing saved yet (chosen in Settings, or before the session list had
  // loaded): save the first manual order, so the list is as static as the mode says.
  // Runs once; the saved order ends it.
  $effect(() => {
    if (groupBy !== 'project' || projectOrderMode !== 'manual' || projectOrder.length > 0) return;
    if (loading || allProjectKeys.length === 0) return;
    untrack(() => onProjectOrderChange(firstManualOrder(), 'manual'));
  });

  function chooseProjectOrderMode(mode: ProjectOrderMode) {
    if (mode === projectOrderMode) return;
    // Manual with nothing saved yet starts from the order on screen, so the list stays as
    // it is. While the session list is still loading it is left to the effect above.
    const order =
      mode === 'manual' && projectOrder.length === 0 && !loading ? firstManualOrder() : projectOrder;
    onProjectOrderChange(order, mode);
  }

  // Swallow the click that follows a drag so the header does not expand or collapse.
  function swallowClickUntilRelease(alreadyReleased: boolean) {
    const swallow = (ev: MouseEvent) => {
      ev.stopPropagation();
      ev.preventDefault();
    };
    window.addEventListener('click', swallow, true);
    const stop = () => {
      window.removeEventListener('pointerup', stop, true);
      window.removeEventListener('pointercancel', stop, true);
      // The click (if any) is dispatched right after pointerup, before this timer runs.
      setTimeout(() => window.removeEventListener('click', swallow, true), 0);
    };
    if (alreadyReleased) {
      stop();
    } else {
      window.addEventListener('pointerup', stop, true);
      window.addEventListener('pointercancel', stop, true);
    }
  }

  function handleHeaderPointerDown(e: PointerEvent, key: string, label: string) {
    // Only a group of the main list can be moved: a row of the "other projects" drawer
    // has no place among the groups on screen.
    // A finger on the list scrolls it; the menu of the heading moves the group instead.
    if (!reorderEnabled || e.button !== 0 || e.pointerType === 'touch' || !reorderableKeys.includes(key)) return;
    if ((e.target as HTMLElement).closest('[data-no-drag]')) return;

    endActiveDrag?.();

    const headerEl = e.currentTarget as HTMLElement;
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let pointerY = startY;
    let active = false;
    let frame = 0;

    const updateSlot = () => {
      if (!scrollEl || !drag) return;
      const blocks = [...scrollEl.querySelectorAll<HTMLElement>('[data-reorder-block]')].map(
        (el) => el.getBoundingClientRect(),
      );
      const slot = insertionSlot(pointerY, blocks);
      if (slot !== drag.slot) drag = { key, slot };
    };

    // Runs only while the pointer sits in an edge zone and the list can still scroll.
    const autoScroll = () => {
      frame = 0;
      if (!active || !scrollEl) return;
      const rect = scrollEl.getBoundingClientRect();
      const over = Math.max(
        rect.top + AUTOSCROLL_EDGE_PX - pointerY,
        pointerY - (rect.bottom - AUTOSCROLL_EDGE_PX),
      );
      if (over <= 0) return;
      const step = Math.min(AUTOSCROLL_MAX_STEP_PX, 2 + over / 3);
      const before = scrollEl.scrollTop;
      scrollEl.scrollTop += pointerY < rect.top + AUTOSCROLL_EDGE_PX ? -step : step;
      if (scrollEl.scrollTop === before) return;
      updateSlot();
      frame = requestAnimationFrame(autoScroll);
    };

    const stopListening = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('blur', onCancel);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (active) {
        document.body.style.cursor = '';
        if (headerEl.hasPointerCapture(pointerId)) headerEl.releasePointerCapture(pointerId);
      }
      endActiveDrag = null;
    };

    const finish = (commit: boolean, released: boolean) => {
      const finished = drag;
      const wasActive = active;
      stopListening();
      active = false;
      drag = null;
      if (!wasActive) return;
      swallowClickUntilRelease(released);
      if (commit && finished) {
        const from = reorderableKeys.indexOf(key);
        commitMove(key, label, finished.slot > from ? finished.slot - 1 : finished.slot);
      }
    };

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      pointerY = ev.clientY;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
        active = true;
        drag = { key, slot: reorderableKeys.indexOf(key) };
        document.body.style.cursor = 'grabbing';
        // Keep receiving moves and the release even when the pointer leaves the window.
        headerEl.setPointerCapture(pointerId);
      }
      ev.preventDefault();
      updateSlot();
      if (!frame) frame = requestAnimationFrame(autoScroll);
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId === pointerId) finish(true, true);
    }
    function onCancel() {
      finish(false, true);
    }
    function onKeydown(ev: KeyboardEvent) {
      if (!matchesShortcut(ev, 'sidebar.cancelProjectDrag')) return;
      if (active) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      finish(false, false);
    }

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('blur', onCancel);
    endActiveDrag = () => finish(false, true);
  }

  /** Move a group one place, and keep the focus on its header. */
  async function stepProject(key: string, label: string, by: -1 | 1) {
    if (!commitMove(key, label, reorderableKeys.indexOf(key) + by)) {
      reorderAnnouncement = `${label} is already ${by < 0 ? 'first' : 'last'}.`;
      return;
    }
    // Moving the group's DOM node can drop focus; put it back on the same header.
    await tick();
    for (const el of scrollEl?.querySelectorAll<HTMLElement>('[data-reorder-toggle]') ?? []) {
      if (el.dataset.reorderToggle === key) {
        el.focus();
        el.scrollIntoView({ block: 'nearest' });
        break;
      }
    }
  }

  async function handleHeaderKeydown(e: KeyboardEvent, key: string, label: string) {
    const up = matchesShortcut(e, 'sidebar.moveProjectUp');
    if (!reorderEnabled || (!up && !matchesShortcut(e, 'sidebar.moveProjectDown'))) return;
    if (!reorderableKeys.includes(key)) return;
    e.preventDefault();
    e.stopPropagation();
    await stepProject(key, label, up ? -1 : 1);
  }

  // ---- Agent chip order: the same pointer drag, sideways along the chip row ----
  //
  // A chip moves among the chips of its own host. In the All hosts view of several hosts
  // that is its host's group; with one host on screen it is the whole row. The saved order
  // is one list of agent ids, so a host shows the same order in every view.

  // The chip being dragged. `slot` is the insertion position among the chips of its group
  // (0 = before the first, the group's length = after the last).
  let chipDrag = $state<{ id: string; groupKey: string; slot: number } | null>(null);

  function chipGroupOf(agentId: string) {
    return chipLayout.groups.find((g) => g.agents.some((a) => a.id === agentId)) ?? null;
  }

  function commitChipMove(agent: AgentConfig, toIndex: number): boolean {
    const group = chipGroupOf(agent.id);
    if (!onAgentOrderChange || !group) return false;
    const ids = group.agents.map((a) => a.id);
    const from = ids.indexOf(agent.id);
    if (toIndex < 0 || toIndex >= ids.length || toIndex === from) return false;
    onAgentOrderChange(agentOrderAfterMove(agents, agentOrder, ids, agent.id, toIndex));
    const where = chipLayout.showHosts && group.hostName ? ` on ${group.hostName}` : '';
    reorderAnnouncement = `${agent.name} moved to position ${toIndex + 1} of ${ids.length}${where}.`;
    return true;
  }

  function resetAgentOrder() {
    if (!onAgentOrderChange || agentOrder.length === 0) return;
    onAgentOrderChange([]);
    reorderAnnouncement = 'Agent order reset.';
  }

  async function focusChip(agentId: string) {
    // Moving the chip's DOM node can drop focus; put it back on the same chip.
    await tick();
    for (const el of chipRowEl?.querySelectorAll<HTMLElement>('[data-agent-chip]') ?? []) {
      if (el.dataset.agentChip === agentId) {
        el.focus();
        break;
      }
    }
  }

  /** Move a chip one place from the keyboard or the menu, and say where it went. */
  function stepChip(agent: AgentConfig, direction: -1 | 1) {
    const group = chipGroupOf(agent.id);
    if (!group) return;
    const from = group.agents.findIndex((a) => a.id === agent.id);
    if (commitChipMove(agent, from + direction)) {
      void focusChip(agent.id);
    } else {
      reorderAnnouncement = `${agent.name} is already ${direction < 0 ? 'first' : 'last'}.`;
    }
  }

  function handleChipKeydown(e: KeyboardEvent, agent: AgentConfig) {
    const left = matchesShortcut(e, 'sidebar.moveAgentLeft');
    if (!onAgentOrderChange || (!left && !matchesShortcut(e, 'sidebar.moveAgentRight'))) return;
    e.preventDefault();
    e.stopPropagation();
    stepChip(agent, left ? -1 : 1);
  }

  let chipRowEl: HTMLDivElement | null = null;

  function handleChipPointerDown(e: PointerEvent, agent: AgentConfig, groupKey: string) {
    // A touch swipe scrolls the row; chips are moved with a mouse or pen, the menu or the keys.
    if (!onAgentOrderChange || e.button !== 0 || e.pointerType === 'touch') return;
    const group = chipLayout.groups.find((g) => g.key === groupKey);
    if (!group || group.agents.length < 2) return;

    endActiveDrag?.();

    const chipEl = e.currentTarget as HTMLElement;
    const scroller = chipEl.closest<HTMLElement>('.iris-overflow-scroller');
    const pointerId = e.pointerId;
    const startX = e.clientX;
    const startY = e.clientY;
    let pointerX = startX;
    let active = false;
    let frame = 0;

    const groupIndex = () => {
      const current = chipLayout.groups.find((g) => g.key === groupKey);
      return current ? current.agents.findIndex((a) => a.id === agent.id) : -1;
    };

    const updateSlot = () => {
      if (!chipRowEl || !chipDrag) return;
      const chips = [...chipRowEl.querySelectorAll<HTMLElement>('[data-agent-chip]')]
        .filter((el) => el.dataset.chipGroup === groupKey)
        .map((el) => el.getBoundingClientRect());
      // `insertionSlot` counts the middles the pointer has passed; here along the row.
      const slot = insertionSlot(
        pointerX,
        chips.map((rect) => ({ top: rect.left, height: rect.width })),
      );
      if (slot !== chipDrag.slot) chipDrag = { id: agent.id, groupKey, slot };
    };

    // Runs only while the pointer sits in an edge zone and the row can still scroll.
    const autoScroll = () => {
      frame = 0;
      if (!active || !scroller) return;
      const rect = scroller.getBoundingClientRect();
      const over = Math.max(
        rect.left + AUTOSCROLL_EDGE_PX - pointerX,
        pointerX - (rect.right - AUTOSCROLL_EDGE_PX),
      );
      if (over <= 0) return;
      const step = Math.min(AUTOSCROLL_MAX_STEP_PX, 2 + over / 3);
      const before = scroller.scrollLeft;
      scroller.scrollLeft += pointerX < rect.left + AUTOSCROLL_EDGE_PX ? -step : step;
      if (scroller.scrollLeft === before) return;
      updateSlot();
      frame = requestAnimationFrame(autoScroll);
    };

    const stopListening = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKeydown, true);
      window.removeEventListener('blur', onCancel);
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      if (active) {
        document.body.style.cursor = '';
        if (chipEl.hasPointerCapture?.(pointerId)) chipEl.releasePointerCapture(pointerId);
      }
      endActiveDrag = null;
    };

    const finish = (commit: boolean, released: boolean) => {
      const finished = chipDrag;
      const wasActive = active;
      stopListening();
      active = false;
      chipDrag = null;
      // A press that never became a drag is a click: the chip's own handler filters.
      if (!wasActive) return;
      swallowClickUntilRelease(released);
      if (commit && finished) {
        const from = groupIndex();
        commitChipMove(agent, finished.slot > from ? finished.slot - 1 : finished.slot);
      }
    };

    function onMove(ev: PointerEvent) {
      if (ev.pointerId !== pointerId) return;
      pointerX = ev.clientX;
      if (!active) {
        if (Math.hypot(ev.clientX - startX, ev.clientY - startY) < DRAG_THRESHOLD_PX) return;
        const from = groupIndex();
        if (from < 0) return finish(false, false);
        active = true;
        chipDrag = { id: agent.id, groupKey, slot: from };
        document.body.style.cursor = 'grabbing';
        // Keep receiving moves and the release even when the pointer leaves the window.
        chipEl.setPointerCapture?.(pointerId);
      }
      ev.preventDefault();
      updateSlot();
      if (!frame) frame = requestAnimationFrame(autoScroll);
    }
    function onUp(ev: PointerEvent) {
      if (ev.pointerId === pointerId) finish(true, true);
    }
    function onCancel() {
      finish(false, true);
    }
    function onKeydown(ev: KeyboardEvent) {
      if (!matchesShortcut(ev, 'sidebar.cancelAgentDrag')) return;
      if (active) {
        ev.preventDefault();
        ev.stopPropagation();
      }
      finish(false, false);
    }

    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKeydown, true);
    window.addEventListener('blur', onCancel);
    endActiveDrag = () => finish(false, true);
  }

  onDestroy(() => {
    endActiveDrag?.();
    if (orderNoticeTimer) clearTimeout(orderNoticeTimer);
  });

  function updateView(partial: Partial<{
    groupBy: GroupByDial;
    orderBy: OrderByDial;
    orderDirection: OrderDirection;
    density: SessionDensity;
  }>) {
    onDialsChange({
      groupBy: partial.groupBy ?? groupBy,
      orderBy: partial.orderBy ?? orderBy,
      orderDirection: partial.orderDirection ?? orderDirection,
      density: partial.density ?? density,
    });
  }

  const collapsedSet = $derived(new Set(collapsedGroups));

  // Project and agent groups hang their sessions under a row-shaped header and show a
  // short preview; date and status ranges are separated by a caption and list everything.
  const nestedGroups = $derived(groupBy === 'project' || groupBy === 'agent');

  function isCollapsed(key: string): boolean {
    return collapsedSet.has(collapsedGroupId(groupBy, key));
  }

  function toggleGroup(key: string) {
    onCollapsedGroupsChange(toggleCollapsedGroup(collapsedGroups, collapsedGroupId(groupBy, key)));
  }

  function toggleSection(id: string) {
    onCollapsedGroupsChange(toggleCollapsedGroup(collapsedGroups, id));
  }

  // Groups "Collapse all" acts on: every group with a header and something under it.
  const foldIds = $derived(
    groups
      .filter((g) => !g.headless && g.sessions.length > 0)
      .map((g) => collapsedGroupId(groupBy, g.key)),
  );
  const allCollapsed = $derived(foldIds.length > 0 && foldIds.every((id) => collapsedSet.has(id)));

  function resetView() {
    showArchived = false;
    hideAutomated = true;
    onDialsChange({ ...DEFAULT_SESSION_VIEW, density: 'comfortable' });
  }

  function expandGroupAll(key: string) {
    expandedGroups = { ...expandedGroups, [key]: !expandedGroups[key] };
  }

  function beginRename(session: SessionSummary, folderId?: string) {
    renaming = { key: sessionKey(session), folderId };
  }

  async function commitRename(session: SessionSummary, title: string) {
    const trimmed = title.trim();
    renaming = null;
    if (!trimmed || trimmed === session.title) return;
    busyKey = sessionKey(session);
    try {
      await onRename(session, trimmed);
    } finally {
      busyKey = null;
    }
  }

  /** Run an action that changes the session; its row is dimmed until it has finished. */
  async function runAction(
    session: SessionSummary,
    fn: (session: SessionSummary) => Promise<void>,
  ) {
    busyKey = sessionKey(session);
    try {
      await fn(session);
    } finally {
      busyKey = null;
    }
  }

  /** Ask before deleting. The menu has closed and given the focus back by now. */
  async function confirmDelete(session: SessionSummary) {
    const confirmed = await confirmDialog({
      title: 'Delete session?',
      message: `${quoteSubject(session.title, 'This session')} will be deleted from ${session.agentName}.`,
      detail: 'This cannot be undone.',
      confirmLabel: 'Delete',
      destructive: true,
    });
    if (confirmed) await runAction(session, () => onDelete(session));
  }

  async function copySessionLink(session: SessionSummary) {
    try {
      await copyText(sessionLink(session));
      showOrderNotice('Session link copied.');
    } catch {
      showOrderNotice('Could not copy the session link.');
    }
  }

  /**
   * The session actions menu, for a right-click on the row and for the row's actions button.
   * The same session may have several rows; `folderId` says which one renames in place.
   */
  function sessionMenu(session: SessionSummary, folderId?: string): MenuEntry[] {
    return sessionMenuItems(session, {
      pinToggle: () => void runAction(session, onPinToggle),
      unreadToggle: onUnreadToggle ? () => onUnreadToggle(session) : null,
      rename: () => beginRename(session, folderId),
      reloadTranscript:
        onReloadTranscript && sessionKey(session) === selectedSessionKey
          ? () => onReloadTranscript(session)
          : null,
      loadingHistory,
      // Naming runs in the background: the row shows its own placeholder, not the busy state.
      regenerateTitle: onRegenerateTitle ? () => void onRegenerateTitle(session) : null,
      canRegenerateTitle: canRegenerateTitle(session),
      fork: () => void runAction(session, onFork),
      copyLink: () => void copySessionLink(session),
      archiveToggle: () => void runAction(session, onArchiveToggle),
      delete: () => void confirmDelete(session),
    });
  }

  function agentChipMenu(agent: AgentConfig): MenuEntry[] {
    const group = chipGroupOf(agent.id);
    return agentChipMenuItems(agent, agentFilter === agent.id, {
      newSession: () => onNewSession({ agentId: agent.id }),
      toggleFilter: () => (agentFilter = agentFilter === agent.id ? null : agent.id),
      openSettings: onOpenAgentSettings
        ? (sectionId) =>
            onOpenAgentSettings(
              agent.id,
              sectionId === 'voice' ? 'voice' : sectionId === 'agent-settings' ? 'models' : 'details',
            )
        : onOpenSettings,
      order:
        onAgentOrderChange && group
          ? {
              index: group.agents.findIndex((a) => a.id === agent.id),
              count: group.agents.length,
              customized: agentOrder.length > 0,
              moveLeft: () => stepChip(agent, -1),
              moveRight: () => stepChip(agent, 1),
              reset: resetAgentOrder,
              moveLeftKeys: shortcutLabel('sidebar.moveAgentLeft'),
              moveRightKeys: shortcutLabel('sidebar.moveAgentRight'),
            }
          : null,
    });
  }

  // ---- Project header: right-click menu, rename in place, remove ----

  /** The configured project behind a group header; null for an inferred or unassigned group. */
  function projectOfGroup(key: string): ProjectConfig | null {
    if (groupBy !== 'project') return null;
    return projects.find((p) => p.name.trim().toLowerCase() === key) ?? null;
  }

  /** The project header being renamed in place, by group key. */
  let renamingProject = $state<string | null>(null);
  let projectNameDraft = $state('');
  let projectRenameSettled = false;

  function beginProjectRename(key: string, project: ProjectConfig) {
    projectNameDraft = project.name;
    projectRenameSettled = false;
    renamingProject = key;
  }

  async function settleProjectRename(project: ProjectConfig, commit: boolean) {
    if (projectRenameSettled) return;
    projectRenameSettled = true;
    renamingProject = null;
    const name = projectNameDraft.trim();
    if (!commit || !onRenameProject || !name || name === project.name) return;
    const problem = validateProjectForm(
      { name, path: project.path, defaultAgentId: project.defaultAgentId ?? '' },
      projects,
      project.id,
    ).name;
    if (problem) {
      showOrderNotice(problem);
      return;
    }
    try {
      await onRenameProject(project, name);
    } catch (err) {
      const failure = parseCommandError(err);
      showOrderNotice(failure.fields.name ?? failure.message);
    }
  }

  const RESTORE_HINT =
    'Search, Pinned and the other groupings still show the sessions. To bring it back, open Settings → Projects → Hidden projects.';

  /** Ask before removing. The menu has closed and given the focus back by now. */
  async function confirmRemoveProject(project: ProjectConfig, others: HiddenProject[]) {
    if (!onRemoveProject) return;
    const starting = agentsUsingProject(agents, project).length;
    const detail = ['Its folder and its sessions are kept.'];
    if (starting > 0) {
      detail.push(
        `${starting === 1 ? '1 agent that starts' : `${starting} agents that start`} there will have no default project.`,
      );
    }
    if (others.length > 0) {
      detail.push(`This also hides the sessions listed here from ${others.map((f) => f.path).join(', ')}.`);
    }
    detail.push(RESTORE_HINT);
    const confirmed = await confirmDialog({
      title: 'Remove project?',
      message: `${quoteSubject(project.name, 'This project')} will be removed from Iris.`,
      detail: detail.join(' '),
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await onRemoveProject(project, others);
    } catch (err) {
      showOrderNotice(parseCommandError(err).message);
    }
  }

  /** Ask before taking a group that is no configured project out of the list. */
  async function confirmHideGroup(label: string, folders: HiddenProject[]) {
    if (!onHideProjects) return;
    const kept =
      folders.length > 1
        ? `The ${folders.length} folders listed here (${folders.map((f) => f.path).join(', ')}) and their sessions are kept.`
        : 'Its folder and its sessions are kept.';
    const confirmed = await confirmDialog({
      title: 'Remove from sidebar?',
      message: `${quoteSubject(label, 'This project')} will be taken out of the project list.`,
      detail: `${kept} ${RESTORE_HINT}`,
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (!confirmed) return;
    try {
      await onHideProjects(folders);
    } catch (err) {
      showOrderNotice(parseCommandError(err).message);
    }
  }

  /** What a right-click on a project or agent group header offers. */
  function groupMenu(group: { key: string; label: string; sessions: SessionSummary[] }): MenuEntry[] {
    const project = projectOfGroup(group.key);
    const own = collapsedGroupId(groupBy, group.key);
    const others = foldIds.filter((id) => id !== own);
    // This menu is shared with agent headings, and Unassigned is not a project.
    const folders =
      groupBy === 'project' && group.key !== UNASSIGNED_GROUP_KEY
        ? unconfiguredFolders(group.sessions, projects, agents, group.label)
        : [];
    return projectMenuItems(
      {
        label: group.label,
        project,
        canCollapseOthers: others.some((id) => !collapsedSet.has(id)),
        filesBlocked: projectFilesBlocked,
      },
      {
        newSession: () => quickNewForGroup(group),
        rename: project && onRenameProject ? () => beginProjectRename(group.key, project) : null,
        changeFolder:
          project && onChangeProjectFolder ? () => onChangeProjectFolder(project) : null,
        openInFiles: project && onOpenProjectInFiles ? () => onOpenProjectInFiles(project) : null,
        // A finger cannot drag a heading, so on a touch screen the menu moves it.
        order:
          viewport.touch && reorderEnabled && reorderableKeys.includes(group.key)
            ? {
                index: reorderableKeys.indexOf(group.key),
                count: reorderableKeys.length,
                moveUp: () => stepProject(group.key, group.label, -1),
                moveDown: () => stepProject(group.key, group.label, 1),
              }
            : null,
        collapseOthers: () =>
          onCollapsedGroupsChange(
            setCollapsedGroups(setCollapsedGroups(collapsedGroups, others, true), [own], false),
          ),
        remove: project && onRemoveProject ? () => void confirmRemoveProject(project, folders) : null,
        hide:
          folders.length > 0 && onHideProjects ? () => void confirmHideGroup(group.label, folders) : null,
      },
    );
  }

  function quickNewForGroup(group: { key: string; label: string; sessions: SessionSummary[] }) {
    const sample = group.sessions[0];
    // The agent filter is passed as a preference only: it never decides the agent of a project.
    const preferredAgentId = agentFilter ?? undefined;
    if (groupBy === 'agent' && sample) {
      onNewSession({ agentId: sample.agentId });
    } else if (groupBy === 'project') {
      const path = resolveProjectPathForGroup(
        group.key,
        group.label,
        group.sessions,
        projects,
        agents,
      );
      // Sessions without a project: the new one must not borrow the project of the session in view.
      onNewSession(
        path
          ? { preferredAgentId, projectPath: path, projectName: group.label }
          : { preferredAgentId, noProject: true },
      );
    } else {
      onNewSession({ preferredAgentId });
    }
  }

  // Bring a project group into view: drop whatever hides it, mark it and focus its header.
  $effect(() => {
    const target = revealProject;
    if (!target || target.seq === lastRevealSeq) return;
    lastRevealSeq = target.seq;
    untrack(() => {
      search = '';
      agentFilter = null;
      selectedProjectKey = target.key;
      const hidden = [SESSIONS_SECTION_ID, collapsedGroupId('project', target.key)].filter((id) =>
        collapsedSet.has(id),
      );
      if (hidden.length > 0) {
        onCollapsedGroupsChange(setCollapsedGroups(collapsedGroups, hidden, false));
      }
      void tick().then(() => {
        for (const el of scrollEl?.querySelectorAll<HTMLElement>('[data-reorder-toggle]') ?? []) {
          if (el.dataset.reorderToggle === target.key) {
            el.focus({ preventScroll: true });
            el.scrollIntoView({ block: 'center' });
            break;
          }
        }
      });
    });
  });

  let skipNextScrollReset = false;

  // Reveal a deep-linked session without wiping matching filters.
  $effect(() => {
    const target = revealSession;
    if (!target || target.seq === lastRevealSessionSeq) return;
    lastRevealSessionSeq = target.seq;
    untrack(() => {
      let filterChanged = false;
      if (search) {
        if (search.trim()) filterChanged = true;
        search = '';
      }
      if (agentFilter !== null && agentFilter !== target.agentId) {
        agentFilter = null;
        filterChanged = true;
      }
      if (target.archived && !showArchived) {
        showArchived = true;
        filterChanged = true;
      }
      if (filterChanged) skipNextScrollReset = true;
      if (selectedSessionKey) {
        const hidden: string[] = [];
        const isPinned = view.pinned.some((s) => sessionKey(s) === selectedSessionKey);
        if (isPinned) {
          if (collapsedSet.has(PINNED_SECTION_ID)) hidden.push(PINNED_SECTION_ID);
        } else {
          if (collapsedSet.has(SESSIONS_SECTION_ID)) hidden.push(SESSIONS_SECTION_ID);
          const owner = groups.find((g) => g.sessions.some((s) => sessionKey(s) === selectedSessionKey));
          if (owner && !owner.headless) {
            const id = collapsedGroupId(groupBy, owner.key);
            if (collapsedSet.has(id)) hidden.push(id);
          }
        }
        if (hidden.length > 0) {
          onCollapsedGroupsChange(setCollapsedGroups(collapsedGroups, hidden, false));
        }
      }
    });
  });

  /** Waiting for the user or failed, also when the approval belongs to a reply Iris does not receive. */
  function needsUser(s: SessionSummary): boolean {
    return sessionNeedsUser(s) || hasExternalApproval(s);
  }

  /**
   * What a group lists before "Show all". The open session stays listed, so an unread or
   * waiting row does not vanish from under the click that opened or answered it.
   */
  function groupPreview(list: SessionSummary[]): SessionSummary[] {
    return previewSessions(list, (s) => needsUser(s) || sessionKey(s) === selectedSessionKey);
  }

  function visibleSlice(groupKey: string, list: SessionSummary[]): SessionSummary[] {
    if (!nestedGroups || expandedGroups[groupKey]) return list;
    return groupPreview(list);
  }

  /** Whether a group hides unread sessions. An open group always lists them. */
  function hasHiddenUnread(group: { key: string; sessions: SessionSummary[] }): boolean {
    return isCollapsed(group.key) && group.sessions.some((s) => s.unread);
  }

  /** Whether a group hides sessions that wait for the user or failed; an open one lists them. */
  function hasHiddenNeedsUser(group: { key: string; sessions: SessionSummary[] }): boolean {
    return isCollapsed(group.key) && group.sessions.some(needsUser);
  }

  function agentColorForGroup(sample: SessionSummary | undefined): string | undefined {
    return sample?.agentColor;
  }

  // ---- Virtualized windowing for long session lists ----

  let scrollTop = $state(0);
  let viewportHeight = $state(0);
  let searchListEl = $state<HTMLDivElement | null>(null);
  let pinnedListEl = $state<HTMLDivElement | null>(null);
  let flatListEl = $state<HTMLDivElement | null>(null);
  let searchListOffset = $state(0);
  let pinnedListOffset = $state(0);
  let flatListOffset = $state(0);
  let subListOffsets = $state<Record<string, number>>({});
  const subListEls = new Map<string, HTMLElement>();

  function trackSubList(el: HTMLElement, id: string) {
    subListEls.set(id, el);
    return {
      destroy() {
        if (subListEls.get(id) === el) subListEls.delete(id);
      },
    };
  }

  function offsetInScroller(el: HTMLElement | null, scroller: HTMLElement | null): number {
    if (!el || !scroller) return 0;
    let y = 0;
    let node: HTMLElement | null = el;
    while (node && node !== scroller) {
      y += node.offsetTop;
      node = node.offsetParent as HTMLElement | null;
    }
    if (node === scroller) return y;
    const scRect = scroller.getBoundingClientRect();
    const elRect = el.getBoundingClientRect();
    if (scRect.height === 0 && elRect.height === 0) return 0;
    return Math.max(0, Math.round(elRect.top - scRect.top + scroller.scrollTop));
  }

  const anyListVirtualized = $derived.by(() => {
    if (searching) return searchResults.length > VIRTUAL_THRESHOLD;
    if (!collapsedSet.has(PINNED_SECTION_ID) && view.pinned.length > VIRTUAL_THRESHOLD) return true;
    if (!nestedGroups && flatItems.length > VIRTUAL_THRESHOLD) return true;
    if (nestedGroups && !collapsedSet.has(SESSIONS_SECTION_ID)) {
      for (const g of groups) {
        if (
          g.sessions.length > VIRTUAL_THRESHOLD &&
          !isCollapsed(g.key) &&
          visibleSlice(g.key, g.sessions).length > VIRTUAL_THRESHOLD
        ) {
          return true;
        }
      }
    }
    for (const f of smartFolders) {
      if (f.open && (view.byFolderId.get(f.id)?.length ?? 0) > VIRTUAL_THRESHOLD) return true;
    }
    return false;
  });

  let wasVirtualized = false;
  $effect(() => {
    const active = anyListVirtualized;
    if (active && !wasVirtualized && scrollEl) {
      const live = scrollEl.scrollTop;
      if (live > 0 && untrack(() => scrollTop) === 0) {
        scrollTop = live;
      }
    }
    wasVirtualized = active;
  });

  function syncListOffsets() {
    const scroller = scrollEl;
    if (!scroller || !anyListVirtualized) return;
    if (searching && searchResults.length > VIRTUAL_THRESHOLD) {
      const nextSearch = offsetInScroller(searchListEl, scroller);
      if (nextSearch !== searchListOffset) searchListOffset = nextSearch;
    }
    if (!searching && view.pinned.length > VIRTUAL_THRESHOLD) {
      const nextPinned = offsetInScroller(pinnedListEl, scroller);
      if (nextPinned !== pinnedListOffset) pinnedListOffset = nextPinned;
    }
    if (!searching && !nestedGroups && flatItems.length > VIRTUAL_THRESHOLD) {
      const nextFlat = offsetInScroller(flatListEl, scroller);
      if (nextFlat !== flatListOffset) flatListOffset = nextFlat;
    }
    if (
      !searching &&
      subListEls.size > 0 &&
      ((nestedGroups && !collapsedSet.has(SESSIONS_SECTION_ID)) || smartFolders.some((f) => f.open))
    ) {
      let changed = false;
      const nextSub: Record<string, number> = {};
      for (const [id, el] of subListEls) {
        const y = offsetInScroller(el, scroller);
        nextSub[id] = y;
        if (subListOffsets[id] !== y) changed = true;
      }
      if (changed || Object.keys(subListOffsets).length !== subListEls.size) {
        subListOffsets = nextSub;
      }
    } else if (Object.keys(subListOffsets).length > 0) {
      subListOffsets = {};
    }
  }

  const heightKey = $derived(`${density}:${textSize}:${viewport.touch ? 1 : 0}`);
  let measuredHeights = $state<{
    key: string;
    row: number | null;
    caption: number | null;
    folderRow: number | null;
  }>({ key: '', row: null, caption: null, folderRow: null });

  const itemHeights = $derived.by(() => {
    const est = estimateSidebarHeights({ density, textSize, touch: viewport.touch });
    if (measuredHeights.key !== heightKey) return est;
    return {
      row: measuredHeights.row ?? est.row,
      caption: measuredHeights.caption ?? est.caption,
      gap: est.gap,
    };
  });

  const folderItemHeights = $derived.by(() => {
    const est = estimateSidebarHeights({ density, textSize, touch: viewport.touch, inFolder: true });
    if (measuredHeights.key !== heightKey) return est;
    return {
      row: measuredHeights.folderRow ?? est.row,
      caption: est.caption,
      gap: est.gap,
    };
  });

  const flatItems = $derived.by(() =>
    searching || nestedGroups || collapsedSet.has(SESSIONS_SECTION_ID)
      ? []
      : flattenSessionGroups(groups, isCollapsed, sessionKey),
  );
  const flatLayout = $derived(buildFlatLayout(flatItems, itemHeights));
  const flatWindow = $derived(
    computeFlatWindow(flatLayout, {
      scrollTop,
      viewportHeight,
      listOffsetTop: flatListOffset,
    }),
  );
  const flatVisibleItems = $derived(flatItems.slice(flatWindow.start, flatWindow.end));

  const searchWindow = $derived(
    searching
      ? computeUniformWindow(searchResults.length, itemHeights.row, itemHeights.gap, {
          scrollTop,
          viewportHeight,
          listOffsetTop: searchListOffset,
        })
      : null,
  );
  const searchVisibleItems = $derived(
    searchWindow ? searchResults.slice(searchWindow.start, searchWindow.end) : [],
  );

  const pinnedWindow = $derived(
    !searching && !collapsedSet.has(PINNED_SECTION_ID)
      ? computeUniformWindow(view.pinned.length, itemHeights.row, itemHeights.gap, {
          scrollTop,
          viewportHeight,
          listOffsetTop: pinnedListOffset,
        })
      : null,
  );
  const pinnedVisibleItems = $derived(
    pinnedWindow ? view.pinned.slice(pinnedWindow.start, pinnedWindow.end) : [],
  );

  function nestedGroupWindow(groupKey: string, count: number) {
    return computeUniformWindow(count, itemHeights.row, itemHeights.gap, {
      scrollTop,
      viewportHeight,
      listOffsetTop: subListOffsets[`group:${groupKey}`] ?? 0,
    });
  }

  function smartFolderWindow(folderId: string, count: number) {
    return computeUniformWindow(count, folderItemHeights.row, folderItemHeights.gap, {
      scrollTop,
      viewportHeight,
      listOffsetTop: subListOffsets[`folder:${folderId}`] ?? 0,
    });
  }

  function handleListScroll() {
    if (!scrollEl || !anyListVirtualized) return;
    const next = scrollEl.scrollTop;
    const maxScroll = Math.max(0, scrollEl.scrollHeight - scrollEl.clientHeight);
    if (shouldUpdateScrollWindow(scrollTop, next, itemHeights.row, maxScroll)) {
      scrollTop = next;
    }
  }

  // Track viewport height (including drawer open/close and window resize).
  $effect(() => {
    const el = scrollEl;
    if (!el) return;
    const update = () => {
      const nextH = el.clientHeight;
      if (nextH !== viewportHeight) viewportHeight = nextH;
      syncListOffsets();
    };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  });

  // Re-measure list container offsets when sections above them change.
  $effect(() => {
    if (!anyListVirtualized) return;
    void [
      searching,
      nestedGroups,
      collapsedGroups,
      view.pinned.length,
      groups.length,
      expandedGroups,
      smartFolders,
      viewport.compact,
      density,
      textSize,
      scrollEl,
      searchListEl,
      pinnedListEl,
      flatListEl,
    ];
    untrack(() => {
      void tick().then(syncListOffsets);
    });
  });

  // Measure actual rendered row/caption heights once per (density, textSize, touch) tuple,
  // adjusting scrollTop if items above the viewport changed height so there is no visual jump.
  $effect(() => {
    const key = heightKey;
    const scroller = scrollEl;
    const needCaption = !searching && !nestedGroups && groups.some((g) => !g.headless);
    const needFolder = !searching && smartFolders.some((f) => f.open);
    const alreadyDone =
      measuredHeights.key === key &&
      measuredHeights.row !== null &&
      (!needCaption || measuredHeights.caption !== null) &&
      (!needFolder || measuredHeights.folderRow !== null);
    if (!scroller || !anyListVirtualized || alreadyDone) return;
    // Re-check as the window moves until each needed item kind has been seen once.
    void [flatWindow.start, searchWindow?.start, pinnedWindow?.start, smartFolders];
    untrack(() => {
      const base = measuredHeights.key === key
        ? measuredHeights
        : { key, row: null, caption: null, folderRow: null };
      let row = base.row;
      let caption = base.caption;
      let folderRow = base.folderRow;
      if (row === null) {
        for (const el of scroller.querySelectorAll<HTMLElement>('[data-session-row]')) {
          if (el.closest('[data-smart-folder-list]') || el.querySelector('input')) continue;
          if (el.offsetHeight > 0) {
            row = el.offsetHeight;
            break;
          }
        }
      }
      if (needCaption && caption === null) {
        const cap = scroller.querySelector<HTMLElement>('[data-group-caption]');
        if (cap && cap.offsetHeight > 0) caption = cap.offsetHeight;
      }
      if (needFolder && folderRow === null) {
        for (const el of scroller.querySelectorAll<HTMLElement>('[data-smart-folder-list] [data-session-row]')) {
          if (el.querySelector('input')) continue;
          if (el.offsetHeight > 0) {
            folderRow = el.offsetHeight;
            break;
          }
        }
      }
      if (
        measuredHeights.key !== key ||
        row !== base.row ||
        caption !== base.caption ||
        folderRow !== base.folderRow
      ) {
        const prevScroll = scroller.scrollTop;
        let delta = 0;
        if (prevScroll > 0) {
          const est = estimateSidebarHeights({ density, textSize, touch: viewport.touch });
          const nextHeights = {
            row: row ?? est.row,
            caption: caption ?? est.caption,
            gap: est.gap,
          };
          if (!searching && !nestedGroups && flatWindow.virtualized && flatWindow.start > 0) {
            const oldStart = flatLayout.offsets[flatWindow.start];
            const nextLayout = buildFlatLayout(flatItems, nextHeights);
            delta = nextLayout.offsets[flatWindow.start] - oldStart;
          } else if (searching && searchWindow?.virtualized && searchWindow.start > 0) {
            delta = searchWindow.start * (nextHeights.row - itemHeights.row);
          }
        }
        measuredHeights = { key, row, caption, folderRow };
        if (delta !== 0) {
          const adjusted = Math.max(0, prevScroll + delta);
          scroller.scrollTop = adjusted;
          scrollTop = adjusted;
        }
      }
    });
  });

  // Reset scroll to the top when the list view itself changes (search, grouping, filters).
  const scrollResetKey = $derived(
    `${search.trim()}\0${groupBy}\0${agentFilter ?? ''}\0${hostFilter ?? ''}\0${showArchived ? 1 : 0}\0${hideAutomated ? 1 : 0}`,
  );
  let lastScrollResetKey: string | null = null;
  $effect(() => {
    const key = scrollResetKey;
    if (lastScrollResetKey === null) {
      lastScrollResetKey = key;
      return;
    }
    if (key === lastScrollResetKey) return;
    lastScrollResetKey = key;
    if (skipNextScrollReset) {
      skipNextScrollReset = false;
      return;
    }
    untrack(() => {
      scrollTop = 0;
      if (scrollEl) scrollEl.scrollTop = 0;
    });
  });

  // Bring a newly selected (or deep-linked) off-screen session into view.
  let lastScrolledSelectedKey: string | null = null;
  let lastScrolledRevealSeq = -1;

  function scrollSelectedIntoView(key: string, forceReveal: boolean): boolean {
    const liveScrollTop = scrollEl?.scrollTop ?? scrollTop;
    const vh = scrollEl?.clientHeight ?? viewportHeight;
    const align = forceReveal ? 'center' : 'nearest';
    let target: number | null = null;
    let found = false;

    if (searching) {
      const idx = searchResults.findIndex((s) => sessionKey(s) === key);
      if (idx >= 0) {
        found = true;
        if (searchResults.length > VIRTUAL_THRESHOLD) {
          target = scrollTopForUniformIndex(
            searchResults.length,
            idx,
            itemHeights.row,
            itemHeights.gap,
            { listOffsetTop: searchListOffset, scrollTop: liveScrollTop, viewportHeight: vh, align },
          );
        }
      }
    } else {
      const pinIdx = view.pinned.findIndex((s) => sessionKey(s) === key);
      if (pinIdx >= 0 && !collapsedSet.has(PINNED_SECTION_ID)) {
        found = true;
        if (view.pinned.length > VIRTUAL_THRESHOLD) {
          target = scrollTopForUniformIndex(
            view.pinned.length,
            pinIdx,
            itemHeights.row,
            itemHeights.gap,
            { listOffsetTop: pinnedListOffset, scrollTop: liveScrollTop, viewportHeight: vh, align },
          );
        }
      } else if (!nestedGroups && !collapsedSet.has(SESSIONS_SECTION_ID)) {
        const idx = flatItems.findIndex(
          (item) => item.kind === 'session' && sessionKey(item.session) === key,
        );
        if (idx >= 0) {
          found = true;
          if (flatItems.length > VIRTUAL_THRESHOLD) {
            target = scrollTopForFlatIndex(flatLayout, idx, {
              listOffsetTop: flatListOffset,
              scrollTop: liveScrollTop,
              viewportHeight: vh,
              align,
            });
          }
        }
      } else if (nestedGroups && !collapsedSet.has(SESSIONS_SECTION_ID)) {
        for (const group of groups) {
          if (!group.headless && isCollapsed(group.key)) continue;
          const visible = visibleSlice(group.key, group.sessions);
          const idx = visible.findIndex((s) => sessionKey(s) === key);
          if (idx >= 0) {
            found = true;
            if (visible.length > VIRTUAL_THRESHOLD) {
              target = scrollTopForUniformIndex(
                visible.length,
                idx,
                itemHeights.row,
                itemHeights.gap,
                {
                  listOffsetTop: subListOffsets[`group:${group.key}`] ?? 0,
                  scrollTop: liveScrollTop,
                  viewportHeight: vh,
                  align,
                },
              );
            }
            break;
          }
        }
      }
      if (!found) {
        for (const folder of smartFolders) {
          if (!folder.open) continue;
          const rows = view.byFolderId.get(folder.id) ?? [];
          const idx = rows.findIndex((s) => sessionKey(s) === key);
          if (idx >= 0) {
            found = true;
            if (rows.length > VIRTUAL_THRESHOLD) {
              target = scrollTopForUniformIndex(
                rows.length,
                idx,
                folderItemHeights.row,
                folderItemHeights.gap,
                {
                  listOffsetTop: subListOffsets[`folder:${folder.id}`] ?? 0,
                  scrollTop: liveScrollTop,
                  viewportHeight: vh,
                  align,
                },
              );
            }
            break;
          }
        }
      }
    }

    if (!found) return false;
    if (target !== null) {
      scrollTop = target;
      if (scrollEl) {
        scrollEl.scrollTop = target;
        const wanted = target;
        void tick().then(() => {
          if (scrollEl && Math.abs(scrollEl.scrollTop - wanted) > 2) {
            scrollEl.scrollTop = wanted;
          }
        });
      }
    }
    return true;
  }

  $effect(() => {
    const key = selectedSessionKey;
    const seq = revealSession?.seq ?? -1;
    if (!key) {
      lastScrolledSelectedKey = null;
      return;
    }
    const seqChanged = seq !== lastScrolledRevealSeq && seq >= 0;
    if (key === lastScrolledSelectedKey && !seqChanged) return;
    void [searching, searchResults, flatItems, groups, view.pinned, collapsedGroups, smartFolders];
    const found = untrack(() => scrollSelectedIntoView(key, seqChanged));
    if (found) {
      lastScrolledSelectedKey = key;
      if (seqChanged) lastScrolledRevealSeq = seq;
    }
  });
</script>

{#snippet sessionRow(s: SessionSummary, underGroupHeader: boolean, folderId?: string)}
  {@const key = sessionKey(s)}
  <SidebarSessionRow
    session={s}
    selected={selectedSessionKey === key}
    busy={busyKey === key}
    {density}
    showAgent={!(underGroupHeader && groupBy === 'agent')}
    showProject={!(underGroupHeader && groupBy === 'project')}
    inFolder={folderId !== undefined}
    externalApproval={folderId !== undefined && hasExternalApproval(s)}
    olderApiChat={isOlderApiChat(s)}
    backgroundTasks={sessionTaskCount(s)}
    subagentSummary={subagentSummary(s)}
    renaming={renaming?.key === key && renaming.folderId === folderId}
    modelTag={s.model ? (modelLabels.get(s.model)?.tag ?? null) : null}
    onSelect={() => {
      selectedProjectKey = null;
      onSelectSession(s);
    }}
    onPinToggle={() => runAction(s, onPinToggle)}
    menu={() => sessionMenu(s, folderId)}
    onOpenMenu={(at, viaKeyboard) =>
      openContextMenu({ ...at, viaKeyboard, label: 'Session actions', items: sessionMenu(s, folderId) })}
    onCommitRename={(title) => commitRename(s, title)}
    onCancelRename={() => (renaming = null)}
    onNeedsTitle={onTitleWanted}
  />
{/snippet}

<!-- Marker on a group header: unread sessions are inside but not listed. Same color token
     as the unread status symbol; it sits in the header's text line, so the row keeps its height. -->
{#snippet hiddenUnreadMark()}
  <span
    class="size-1.5 shrink-0 rounded-full"
    style="background-color: var(--ok);"
    data-unread-marker
    title="Unread sessions inside"
    aria-hidden="true"
  ></span>
{/snippet}

<!-- Marker on a project or agent header: a session inside waits for the user or failed. It is
     the rows' own diamond. The header's label says it in words. -->
{#snippet hiddenNeedsUserMark()}
  <span class="shrink-0" data-needs-user-marker title="Waiting or failed sessions inside" aria-hidden="true">
    <SessionStatusSymbol symbol="approval" label={null} />
  </span>
{/snippet}

{#snippet caret(open: boolean, revealClass: string)}
  <SidebarIcon
    name="chevron"
    size={11}
    class="iris-dim opacity-0 transition {open ? 'rotate-90' : ''} {revealClass}"
  />
{/snippet}

<!-- Header of a top-level section ("Pinned", "Sessions"): label, caret on hover, actions. -->
{#snippet sectionHeader(id: string, label: string, actions?: import('svelte').Snippet)}
  {@const open = !collapsedSet.has(id)}
  <div class="group/section flex shrink-0 items-center justify-between gap-1 pb-1 pl-2 pr-1 pt-1.5">
    <button
      type="button"
      data-section-toggle
      class="iris-focus-ring group/label flex min-w-0 items-center gap-1 rounded-sm text-left"
      aria-expanded={open}
      onclick={() => toggleSection(id)}
    >
      <span class="truncate text-scaled-[11px] font-medium leading-none iris-dim">{label}</span>
      {@render caret(
        open,
        'group-hover/label:opacity-100 group-focus-visible/label:opacity-100',
      )}
    </button>
    {#if actions}
      <div class="flex shrink-0 items-center gap-0.5">{@render actions()}</div>
    {/if}
  </div>
{/snippet}

{#snippet sessionsHeaderActions()}
  <button
    type="button"
    class="iris-focus-ring iris-wash-hover grid size-6 place-items-center rounded-md iris-dim opacity-0 transition-opacity focus-visible:opacity-100 group-hover/section:opacity-100 pointer-coarse:size-[44px] pointer-coarse:opacity-100"
    aria-label={groupBy === 'project' ? 'New project' : 'New session'}
    title={groupBy === 'project' ? 'New project' : 'New session (Ctrl+N)'}
    onclick={() => {
      if (groupBy === 'project') {
        onAddProject();
      } else {
        onNewSession({ preferredAgentId: agentFilter ?? undefined });
      }
    }}
  >
    <SidebarIcon name="plus" size={12} />
  </button>
  <SidebarViewMenu
    {groupBy}
    {orderBy}
    {orderDirection}
    {density}
    {showArchived}
    showAutomated={!hideAutomated}
    customized={isSessionViewCustomized({ groupBy, orderBy, orderDirection }) ||
      density !== 'comfortable' ||
      showArchived ||
      !hideAutomated}
    canFold={foldIds.length > 0}
    {allCollapsed}
    {projectOrderMode}
    onViewChange={updateView}
    onShowArchivedChange={(show) => (showArchived = show)}
    onShowAutomatedChange={(show) => (hideAutomated = !show)}
    onResetView={resetView}
    onFoldAll={(collapse) =>
      onCollapsedGroupsChange(setCollapsedGroups(collapsedGroups, foldIds, collapse))}
    onProjectOrderModeChange={chooseProjectOrderMode}
    {onOpenNeedsAttention}
    {needsAttentionCount}
    {onRefresh}
  />
{/snippet}

<!-- Row-shaped header of a project or agent group; its sessions hang underneath. -->
{#snippet groupRowHeader(group: { key: string; label: string; sessions: SessionSummary[] }, movable: boolean)}
  {@const collapsed = isCollapsed(group.key)}
  {@const hasSessions = group.sessions.length > 0}
  {@const hiddenUnread = hasHiddenUnread(group)}
  {@const hiddenNeedsUser = hasHiddenNeedsUser(group)}
  {@const insideNote = `${hiddenNeedsUser ? ', waiting or failed sessions inside' : ''}${hiddenUnread ? ', unread sessions inside' : ''}`}
  {@const renamed = renamingProject === group.key ? projectOfGroup(group.key) : null}
  <div
    class="iris-row group/hdr grid min-h-6.5 grid-cols-[minmax(0,1fr)_auto] items-stretch pr-1 {movable
      ? 'cursor-grab'
      : ''} {groupBy === 'project' && selectedProjectKey === group.key ? 'iris-row-selected' : ''}"
    data-reorder-group={movable ? group.key : undefined}
    data-group-header={group.key}
    use:menuTarget={renamed
      ? null
      : { label: `${group.label} actions`, exclusive: true, items: () => groupMenu(group) }}
  >
    {#if renamed}
      <div class="flex min-w-0 items-center gap-1.5 py-0.5 pl-2 pr-1.5">
        <span class="grid size-3.5 shrink-0 place-items-center iris-dim">
          <SidebarIcon name="folder" />
        </span>
        <!-- svelte-ignore a11y_autofocus -->
        <input
          autofocus
          bind:value={projectNameDraft}
          aria-label="Project name"
          maxlength="60"
          class="iris-input block w-full min-w-0 px-1.5 py-0.5 text-xs"
          data-project-rename
          onblur={() => void settleProjectRename(renamed, true)}
          onkeydown={(e) => {
            if (matchesShortcut(e, 'sidebar.commitRename')) void settleProjectRename(renamed, true);
            if (matchesShortcut(e, 'sidebar.cancelRename')) {
              e.stopPropagation();
              void settleProjectRename(renamed, false);
            }
          }}
        />
      </div>
    {:else}
    <button
      type="button"
      data-reorder-toggle={group.key}
      class="iris-focus-ring flex min-w-0 items-center gap-1.5 rounded-[inherit] py-0.5 pl-2 pr-1.5 text-left"
      onclick={() => hasSessions && toggleGroup(group.key)}
      onpointerdown={movable ? (e) => handleHeaderPointerDown(e, group.key, group.label) : undefined}
      onkeydown={movable ? (e) => handleHeaderKeydown(e, group.key, group.label) : undefined}
      aria-expanded={hasSessions ? !collapsed : undefined}
      aria-keyshortcuts={movable ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      aria-label={movable
        ? `${group.label}, ${hasSessions ? (collapsed ? 'collapsed' : 'expanded') : 'empty'}, ${group.sessions.length} sessions${insideNote}. Alt plus arrow up or arrow down moves this project group.`
        : `${group.label}, ${group.sessions.length} sessions${insideNote}`}
    >
      <!-- Lead cell: the group's glyph, swapped for a grip while a movable header is hovered. -->
      <span class="relative grid size-3.5 shrink-0 place-items-center iris-dim">
        <span
          class="grid place-items-center transition-opacity {movable
            ? 'group-hover/hdr:opacity-0 group-has-[:focus-visible]/hdr:opacity-0'
            : ''}"
        >
          {#if groupBy === 'agent'}
            <span
              class="iris-agent-dot size-1.5 rounded-full"
              style={agentColorStyle(agentColorForGroup(group.sessions[0]) ?? 'currentColor')}
            ></span>
          {:else}
            <SidebarIcon name={group.key === UNASSIGNED_GROUP_KEY ? 'home' : 'folder'} />
          {/if}
        </span>
        {#if movable}
          <SidebarIcon
            name="grabber"
            size={12}
            class="absolute opacity-0 transition-opacity group-hover/hdr:opacity-80 group-has-[:focus-visible]/hdr:opacity-80"
          />
        {/if}
      </span>
      <span class="min-w-0 truncate text-scaled-[13px] leading-[1.35]" title={group.label}>{group.label}</span>
      {#if hiddenNeedsUser}
        {@render hiddenNeedsUserMark()}
      {/if}
      {#if hiddenUnread}
        {@render hiddenUnreadMark()}
      {/if}
      {#if hasSessions}
        {@render caret(
          !collapsed,
          'group-hover/hdr:opacity-100 group-has-[:focus-visible]/hdr:opacity-100',
        )}
      {/if}
    </button>
    {/if}
    <div class="flex shrink-0 items-center">
      <button
        type="button"
        data-no-drag
        class="iris-focus-ring iris-wash-hover grid size-5 place-items-center rounded iris-dim opacity-0 transition-opacity focus-visible:opacity-100 group-hover/hdr:opacity-100 pointer-coarse:size-[44px] pointer-coarse:opacity-100"
        aria-label="New session in {group.label}"
        title="New session in {group.label}"
        onclick={() => quickNewForGroup(group)}
      >
        <SidebarIcon name="plus" size={12} />
      </button>
      {#if viewport.touch}
        <button
          type="button"
          data-no-drag
          data-group-actions={group.key}
          class="iris-focus-ring iris-wash-hover grid size-[44px] place-items-center rounded iris-dim"
          aria-label="Actions for {group.label}"
          aria-haspopup="menu"
          onclick={(e) => {
            const box = e.currentTarget.getBoundingClientRect();
            openContextMenu({ x: box.left, y: box.bottom + 4, label: `${group.label} actions`, items: groupMenu(group) });
          }}
        >
          <SidebarIcon name="kebab" />
        </button>
      {/if}
    </div>
  </div>
{/snippet}

<!-- Caption separating date or status ranges: small label, hairline, caret and "+" on hover. -->
{#snippet groupCaption(group: { key: string; label: string; sessions: SessionSummary[] })}
  {@const collapsed = isCollapsed(group.key)}
  <div
    class="group/hdr flex select-none items-center gap-2 pb-0.5 pl-2 pr-1 pt-2"
    data-group-caption={group.key}
  >
    <button
      type="button"
      data-section-toggle
      class="iris-focus-ring flex min-w-0 flex-1 items-center gap-2 rounded-sm text-left"
      aria-expanded={!collapsed}
      aria-label="{collapsed ? 'Show' : 'Hide'} {group.label} sessions{hasHiddenUnread(group)
        ? ', unread sessions inside'
        : ''}"
      onclick={() => toggleGroup(group.key)}
    >
      <span class="shrink-0 truncate text-scaled-[10px] font-semibold uppercase tracking-[0.12em] iris-dim">
        {group.label}
      </span>
      {#if hasHiddenUnread(group)}
        {@render hiddenUnreadMark()}
      {/if}
      {@render caret(
        !collapsed,
        'group-hover/hdr:opacity-100 group-has-[:focus-visible]/hdr:opacity-100',
      )}
      <span class="iris-hairline-t h-0 min-w-4 flex-1" aria-hidden="true"></span>
    </button>
    {#if groupBy === 'updated'}
      <button
        type="button"
        class="iris-focus-ring iris-wash-hover grid size-5 shrink-0 place-items-center rounded iris-dim opacity-0 transition-opacity focus-visible:opacity-100 group-hover/hdr:opacity-100 pointer-coarse:size-[44px] pointer-coarse:opacity-100"
        aria-label="New session"
        title="New session"
        onclick={() => onNewSession({ preferredAgentId: agentFilter ?? undefined })}
      >
        <SidebarIcon name="plus" size={12} />
      </button>
    {/if}
  </div>
{/snippet}

{#snippet emptyNote(text: string)}
  <div class="grid min-h-16 place-items-center rounded-lg px-2 text-center text-xs iris-dim">
    <div>
      <p class="[overflow-wrap:anywhere]">{text}</p>
      {#if agentFilter || hostFilter}
        <button
          type="button"
          class="iris-control mt-2 px-2.5 py-1 text-scaled-[11px]"
          onclick={() => {
            search = '';
            agentFilter = null;
            if (hostFilter !== null) onHostFilterChange(null);
          }}
        >
          Show all
        </button>
      {/if}
    </div>
  </div>
{/snippet}

<!-- The sidebar is one of the two regions with its own text size: everything inside
     derives its sizes from the scale set here. The pane width belongs to SidebarFrame and
     does not follow it. -->
<aside
  class="iris-sidebar iris-text-scale flex w-full min-w-0 flex-col"
  data-zoom-region="sidebar"
  style={textScaleStyle(textSize)}
  onpointerenter={() => (pointerInside = true)}
  onpointerleave={() => (pointerInside = false)}
  onfocusin={(e) => (focusInside = isKeyboardFocus(e.target))}
  onfocusout={(e) => {
    const next = e.relatedTarget;
    if (!(next instanceof Node && e.currentTarget.contains(next))) focusInside = false;
  }}
>
  <div class="sr-only" aria-live="polite">{reorderAnnouncement}</div>

  <div class="shrink-0 space-y-1.5 px-2 pb-1 pt-2">
    <!-- Search + new session -->
    <div class="flex items-center gap-1.5">
      <div class="relative min-w-0 flex-1">
        <input
          bind:value={search}
          type="text"
          placeholder="Search sessions…"
          aria-label="Search sessions"
          title="Search the names of the sessions in this list"
          class="iris-input w-full px-2.5 py-1.5 pr-6 text-xs"
          onkeydown={(e) => {
            if (e.key === 'Escape' && search) {
              e.stopPropagation();
              search = '';
            }
          }}
        />
        {#if search}
          <button
            type="button"
            class="iris-search-clear absolute right-1.5 top-1/2 -translate-y-1/2 rounded px-1 text-xs iris-dim hover:opacity-100"
            onclick={() => (search = '')}
            aria-label="Clear search"
            title="Clear search"
          >
            ×
          </button>
        {/if}
      </div>

      <button
        type="button"
        class="iris-btn-primary shrink-0 whitespace-nowrap px-2.5 py-1.5 text-xs"
        onclick={() => onNewSession({ preferredAgentId: agentFilter ?? undefined })}
        title="New session (Ctrl+N)"
      >
        + New
      </button>
    </div>

    <!-- Agent filter chips. A chip is dragged along the row to reorder it within its host. -->
    <OverflowRow label="Filter by agent" revealKey={agentFilter} class="iris-agent-filters text-scaled-[11px]">
      <div class="contents" bind:this={chipRowEl}>
      <button
        type="button"
        class="iris-tap shrink-0 px-2.5 py-0.5 {agentFilter === null
          ? 'iris-pill-active font-medium'
          : 'iris-pill'}"
        aria-pressed={agentFilter === null}
        data-overflow-current={agentFilter === null ? '' : undefined}
        onclick={() => (agentFilter = null)}
      >
        All
      </button>
      {#each chipLayout.groups as group (group.key)}
        {#if chipLayout.showHosts && group.hostName}
          <span
            class="max-w-32 shrink-0 select-none truncate pl-1.5 text-scaled-[10px] font-medium iris-dim"
            data-chip-host={group.key}
            title="Agents on {group.hostName}"
          >
            {group.hostName}
          </span>
        {/if}
        {@const movable = onAgentOrderChange !== null && group.agents.length > 1}
        {#each group.agents as a, chipIndex (a.id)}
          {@const dropHere = chipDrag !== null && chipDrag.groupKey === group.key}
          {@const unreadCount = unreadCounts.get(a.id) ?? 0}
          {@const chipText = agentChipLabel(a.name, group.hostName, chipLayout.showHosts, unreadCount)}
          <button
            type="button"
            class="iris-tap relative inline-flex shrink-0 items-center gap-1 whitespace-nowrap px-2.5 py-0.5 {agentFilter ===
            a.id
              ? 'iris-pill-active font-medium'
              : 'iris-pill'} {chipDrag?.id === a.id ? 'opacity-60' : ''}"
            aria-pressed={agentFilter === a.id}
            aria-label={chipText.ariaLabel}
            aria-keyshortcuts={movable ? 'Alt+ArrowLeft Alt+ArrowRight' : undefined}
            data-overflow-current={agentFilter === a.id ? '' : undefined}
            title={chipText.title}
            data-agent-chip={a.id}
            data-chip-group={group.key}
            use:menuTarget={{ label: `${a.name} agent`, exclusive: true, items: () => agentChipMenu(a) }}
            onclick={() => (agentFilter = agentFilter === a.id ? null : a.id)}
            onpointerdown={(e) => handleChipPointerDown(e, a, group.key)}
            onkeydown={(e) => handleChipKeydown(e, a)}
            animate:flip={{ duration: groupMoveDuration() }}
          >
            {#if dropHere && chipDrag?.slot === chipIndex}
              <span class="iris-drop-line iris-chip-drop-line" data-side="before" aria-hidden="true"></span>
            {/if}
            <span class="iris-agent-dot h-1.5 w-1.5 shrink-0 rounded-full" style={agentColorStyle(a.color)}></span>
            <span>{a.name}</span>
            {#if unreadCount > 0}
              <span
                class="iris-agent-unread text-scaled-[10px]"
                data-agent-unread={unreadCount}
                aria-hidden="true"
              >
                {formatUnreadCount(unreadCount)}
              </span>
            {/if}
            {#if dropHere && chipDrag?.slot === group.agents.length && chipIndex === group.agents.length - 1}
              <span class="iris-drop-line iris-chip-drop-line" data-side="after" aria-hidden="true"></span>
            {/if}
          </button>
        {/each}
      {/each}
      </div>
    </OverflowRow>
  </div>

  <!-- Non-blocking Unreachable Agent Banner -->
  <OfflineBanner {errors} onRetry={() => onRefresh(true)} />

  <!-- The list is also where a folder dragged in from the file manager is dropped. -->
  <div class="relative flex min-h-0 flex-1 flex-col">
    {#if orderNotice}
      <!-- Read out through the live region above; this copy is for the eye. -->
      <div
        class="iris-float pointer-events-none absolute inset-x-2 bottom-2 z-20 truncate px-2.5 py-1.5 text-center text-xs"
        data-order-notice
        aria-hidden="true"
      >
        {orderNotice}
      </div>
    {/if}
    {#if folderDropHover}
      <div
        class="iris-drag-overlay pointer-events-none absolute inset-1.5 z-20 flex items-center justify-center rounded-xl px-3 text-center text-xs font-medium"
      >
        Drop the folder to add it as a project
      </div>
    {/if}
  <div
    class="relative min-h-0 flex-1 overflow-y-auto px-1.5 pb-2"
    data-zoom-scroll
    bind:this={scrollEl}
    onscroll={handleListScroll}
    use:pullToRefresh={{ onRefresh, enabled: drag === null }}
    data-folder-drop={groupBy === 'project' ? 'projects' : undefined}
  >
    {#if loading && sessions.length === 0}
      <div class="space-y-px p-1">
        {#each [1, 2, 3, 4, 5, 6] as _}
          <div class="iris-skeleton h-6.5 animate-pulse rounded-lg"></div>
        {/each}
      </div>
    {:else if searching}
      <!-- A search replaces the sections with one flat list of matches. -->
      <div class="flex shrink-0 items-center pb-1 pl-2 pt-1.5">
        <span class="text-scaled-[11px] font-medium leading-none iris-dim">Results</span>
      </div>
      {#if searchResults.length === 0}
        {@render emptyNote(`No sessions match “${search.trim()}”.`)}
      {:else}
        <div class="grid grid-cols-[minmax(0,1fr)] gap-px" bind:this={searchListEl}>
          {#if searchWindow && searchWindow.topPad > 0}
            <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="top" style:height="{searchWindow.topPad}px"></div>
          {/if}
          {#each searchVisibleItems as s (sessionKey(s))}
            {@render sessionRow(s, false)}
          {/each}
          {#if searchWindow && searchWindow.bottomPad > 0}
            <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="bottom" style:height="{searchWindow.bottomPad}px"></div>
          {/if}
        </div>
      {/if}
      {#if onSearchMessages}
        <button
          type="button"
          class="iris-row iris-focus-ring mt-1 flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs pointer-coarse:min-h-10"
          title="Search inside messages, settings and actions (Ctrl+K)"
          data-search-messages
          onclick={() => onSearchMessages(search.trim())}
        >
          <SidebarIcon name="search" size={12} class="shrink-0" />
          <span class="min-w-0 truncate">Search messages for “{search.trim()}”</span>
        </button>
      {/if}
    {:else}
      {#if viewport.compact && onSearchMessages}
        <!-- A phone has no Ctrl+K. -->
        <button
          type="button"
          class="iris-row iris-focus-ring mt-1 flex w-full items-center gap-1.5 px-2 py-1.5 text-left text-xs"
          data-search-everything
          onclick={() => onSearchMessages('')}
        >
          <SidebarIcon name="search" size={12} class="shrink-0" />
          <span class="min-w-0 truncate">Search messages, settings and actions</span>
        </button>
      {/if}
      <!-- PINNED -->
      {@render sectionHeader(PINNED_SECTION_ID, 'Pinned')}
      {#if !collapsedSet.has(PINNED_SECTION_ID)}
        <div class="grid grid-cols-[minmax(0,1fr)] gap-px pb-1" bind:this={pinnedListEl}>
          {#if view.pinned.length === 0}
            <div class="flex min-h-7 items-center gap-1.5 pl-2 text-xs iris-dim">
              <span class="grid size-3.5 shrink-0 place-items-center opacity-70">
                <SidebarIcon name="pin" size={12} />
              </span>
              <span class="truncate">{viewport.touch ? 'Pin a session from its menu' : 'Shift-click a session to pin'}</span>
            </div>
          {:else}
            {#if pinnedWindow && pinnedWindow.topPad > 0}
              <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="top" style:height="{pinnedWindow.topPad}px"></div>
            {/if}
            {#each pinnedVisibleItems as s (sessionKey(s))}
              {@render sessionRow(s, false)}
            {/each}
            {#if pinnedWindow && pinnedWindow.bottomPad > 0}
              <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="bottom" style:height="{pinnedWindow.bottomPad}px"></div>
            {/if}
          {/if}
        </div>
      {/if}

      <!-- SESSIONS / PROJECTS -->
      {@render sectionHeader(
        SESSIONS_SECTION_ID,
        groupBy === 'project' ? 'Projects' : 'Sessions',
        sessionsHeaderActions,
      )}
      {#if !collapsedSet.has(SESSIONS_SECTION_ID)}
        {#if !listed.length && (groupBy !== 'project' || groups.length === 0)}
          {@render emptyNote(
            view.regular.length > 0
              ? 'These projects are hidden. Restore them in Settings → Projects.'
              : view.search.length > view.pinned.length
              ? 'Matching sessions are in Smart Folders below.'
              : agentFilter || hostFilter
                ? 'No sessions match these filters'
                : view.pinned.length > 0
                  ? 'Everything here is pinned. Unpin a session to show it here.'
                  : 'No sessions yet',
          )}
        {:else if !nestedGroups}
          <div class="grid grid-cols-[minmax(0,1fr)] gap-px" bind:this={flatListEl}>
            {#if flatWindow.topPad > 0}
              <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="top" style:height="{flatWindow.topPad}px"></div>
            {/if}
            {#each flatVisibleItems as item (item.key)}
              {#if item.kind === 'caption'}
                {@render groupCaption(item.group)}
              {:else}
                {@render sessionRow(item.session, false)}
              {/if}
            {/each}
            {#if flatWindow.bottomPad > 0}
              <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="bottom" style:height="{flatWindow.bottomPad}px"></div>
            {/if}
          </div>
        {:else}
          <div class="grid grid-cols-[minmax(0,1fr)] gap-px">
            {#each groups as group (group.key)}
              {@const visible = visibleSlice(group.key, group.sessions)}
              {@const hiddenCount = group.sessions.length - visible.length}
              {@const movable = reorderEnabled && isReorderableProjectKey(group.key)}
              {@const moveIndex = movable ? reorderableKeys.indexOf(group.key) : -1}
              {@const collapsed = !group.headless && isCollapsed(group.key)}
              {@const groupWin = !collapsed && visible.length > VIRTUAL_THRESHOLD ? nestedGroupWindow(group.key, visible.length) : null}
              {@const groupSlice = groupWin ? visible.slice(groupWin.start, groupWin.end) : visible}
              <div
                class="relative {drag?.key === group.key ? 'opacity-60' : ''}"
                data-reorder-block={movable ? group.key : undefined}
                animate:flip={{ duration: groupMoveDuration() }}
              >
                {#if drag && movable && drag.slot === moveIndex}
                  <div
                    class="iris-drop-line pointer-events-none absolute inset-x-1 -top-px z-10 h-0.5 rounded-full"
                    aria-hidden="true"
                  ></div>
                {/if}

                {@render groupRowHeader(group, movable)}

                {#if !collapsed && group.sessions.length > 0}
                  <div
                    class="grid grid-cols-[minmax(0,1fr)] gap-px pb-1 pl-2"
                    use:trackSubList={`group:${group.key}`}
                  >
                    {#if groupWin && groupWin.topPad > 0}
                      <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="top" style:height="{groupWin.topPad}px"></div>
                    {/if}
                    {#each groupSlice as s (sessionKey(s))}
                      {@render sessionRow(s, true)}
                    {/each}
                    {#if groupWin && groupWin.bottomPad > 0}
                      <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="bottom" style:height="{groupWin.bottomPad}px"></div>
                    {/if}

                    {#if hiddenCount > 0}
                      <button
                        type="button"
                        class="iris-row iris-focus-ring min-h-6.5 truncate px-2 py-0.5 pl-7.5 text-left text-xs iris-dim"
                        onclick={() => expandGroupAll(group.key)}
                      >
                        Show all {group.sessions.length} sessions
                      </button>
                    {:else if expandedGroups[group.key] && groupPreview(group.sessions).length < group.sessions.length}
                      <button
                        type="button"
                        class="iris-row iris-focus-ring min-h-6.5 truncate px-2 py-0.5 pl-7.5 text-left text-xs iris-dim"
                        onclick={() => expandGroupAll(group.key)}
                      >
                        Show fewer
                      </button>
                    {/if}
                  </div>
                {/if}

                {#if drag && movable && drag.slot === reorderableKeys.length && moveIndex === reorderableKeys.length - 1}
                  <div
                    class="iris-drop-line pointer-events-none absolute inset-x-1 -bottom-px z-10 h-0.5 rounded-full"
                    aria-hidden="true"
                  ></div>
                {/if}
              </div>
            {/each}
          </div>
        {/if}
        {#if otherProjectGroups.length > 0}
          <div class="pt-1" data-other-projects>
            <button
              type="button"
              class="iris-row iris-focus-ring flex min-h-6.5 w-full items-center gap-1.5 px-2 py-0.5 text-left text-scaled-[11px] iris-dim"
              aria-expanded={showOtherProjects}
              data-other-projects-toggle
              onclick={() => (showOtherProjects = !showOtherProjects)}
            >
              <SidebarIcon
                name="chevron"
                size={11}
                class="shrink-0 transition {showOtherProjects ? 'rotate-90' : ''}"
              />
              <span class="truncate">
                {otherProjectGroups.length === 1
                  ? '1 other project'
                  : `${otherProjectGroups.length} other projects`}
              </span>
            </button>
            {#if showOtherProjects}
              <div class="grid grid-cols-[minmax(0,1fr)] gap-px pt-0.5 opacity-80">
                {#each otherProjectGroups as group (group.key)}
                  {@render groupRowHeader(group, false)}
                {/each}
              </div>
            {/if}
          </div>
        {/if}
      {/if}

      {#if smartFolders.length}
        <section aria-label="Smart Folders" class="pt-2">
          <h2 class="pb-1 pl-2 text-scaled-[11px] font-medium iris-dim">Smart Folders</h2>
          {#each smartFolders as folder (folder.id)}
            {@const rows = view.byFolderId.get(folder.id) ?? []}
            {@const approvals = rows.filter((s) => (s.status === 'needs_approval' && s.awaiting !== 'answer') || hasExternalApproval(s)).length}
            {@const folderUnread = rows.filter((s) => s.unread).length}
            <button
              type="button"
              class="iris-row iris-focus-ring flex min-h-7 w-full flex-wrap items-center gap-x-1.5 px-2 py-1 text-left"
              aria-expanded={folder.open}
              title={folderUnread ? `${folder.name}, ${folderUnread} unread` : folder.name}
              data-smart-folder={folder.id}
              onclick={() => onToggleSmartFolder?.(folder.id)}
            >
              <SidebarIcon name="chevron" size={11} class="iris-dim transition {folder.open ? 'rotate-90' : ''}" />
              <span class="min-w-0 flex-1 basis-20 truncate text-scaled-[13px]">{folder.name}</span>
              {#if folderUnread}
                <span class="sr-only">, {folderUnread} unread</span>
              {/if}
              <span class="text-scaled-[11px] iris-dim">({rows.length})</span>
              {#if folderUnread}
                <span class="iris-agent-unread text-scaled-[10px]" data-folder-unread={folderUnread} aria-hidden="true">
                  {formatUnreadCount(folderUnread)}
                </span>
              {/if}
              {#if approvals}
                <span class="ml-auto text-scaled-[11px] text-[var(--warn-ink)]">
                  {approvals} {approvals === 1 ? 'needs' : 'need'} approval
                </span>
              {/if}
            </button>
            {#if folder.open}
              {@const folderWin = rows.length > VIRTUAL_THRESHOLD ? smartFolderWindow(folder.id, rows.length) : null}
              {@const folderSlice = folderWin ? rows.slice(folderWin.start, folderWin.end) : rows}
              <div
                class="grid grid-cols-[minmax(0,1fr)] gap-px pb-1 pl-2"
                data-smart-folder-list={folder.id}
                use:trackSubList={`folder:${folder.id}`}
              >
                {#if rows.length === 0}
                  <p class="py-1 pl-5 text-xs iris-dim">No matching sessions</p>
                {:else}
                  {#if folderWin && folderWin.topPad > 0}
                    <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="top" style:height="{folderWin.topPad}px"></div>
                  {/if}
                  {#each folderSlice as s (sessionKey(s))}
                    {@render sessionRow(s, false, folder.id)}
                  {/each}
                  {#if folderWin && folderWin.bottomPad > 0}
                    <div class="pointer-events-none" aria-hidden="true" data-virtual-spacer="bottom" style:height="{folderWin.bottomPad}px"></div>
                  {/if}
                {/if}
              </div>
            {/if}
          {/each}
        </section>
      {/if}
    {/if}
  </div>
  </div>

  {#if onOpenNeedsAttention}
    {@const hasAlert = needsAttentionCount > 0 || needsAttentionWarning}
    <div class="iris-hairline-t shrink-0 px-2 py-1.5">
      <button
        type="button"
        class="iris-row iris-focus-ring flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs pointer-coarse:min-h-10 {hasAlert
          ? 'iris-text'
          : 'iris-muted'}"
        aria-haspopup="dialog"
        aria-expanded={needsAttentionOpen}
        data-sidebar-needs-attention
        onclick={(e) => onOpenNeedsAttention(e.currentTarget)}
      >
        {#if hasAlert}
          <span class="iris-dot-warn-glow h-1.5 w-1.5 shrink-0 rounded-full" aria-hidden="true"></span>
        {:else}
          <SidebarIcon name="check" size={12} class="shrink-0 iris-dim" />
        {/if}
        <span class="min-w-0 flex-1 truncate font-medium">{hasAlert ? 'Needs attention' : 'Nothing needs attention'}</span>
        {#if needsAttentionCount > 0}
          <span
            class="iris-tint-warn rounded-full px-1.5 py-0.5 font-mono text-scaled-[10.5px] font-medium tabular-nums"
            data-sidebar-needs-attention-count
          >
            {needsAttentionCount}
          </span>
        {:else if needsAttentionWarning}
          <span class="text-scaled-[11px] font-medium iris-warn-ink" data-sidebar-needs-attention-warning>Check</span>
        {/if}
      </button>
    </div>
  {/if}
</aside>

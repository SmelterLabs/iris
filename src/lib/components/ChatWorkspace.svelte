<script lang="ts">
  import { tick, untrack } from 'svelte';
  import { assistantBubbleWidth, bubbleClass } from '../chatBubbles';
  import { getSessionMessages } from '../ipc';
  import { renderMarkdown } from '../markdown';
  import { isRunTerminal } from '../runs';
  import { matchesShortcut } from '../shortcuts';
  import { modelAccessibleName } from '../modelDisplay';
  import {
    formatRelativeTime,
    getProjectBadgeInfo,
    isWritableApiSession,
  } from '../sessions';
  import {
    extractSlashQuery,
    filterSlashItems,
    parseBuiltinCommand,
    type SlashItem,
  } from '../slashCommands';
  import {
    buildHistoryTurns,
    buildLiveTurn,
    buildPendingTurn,
    carryFoldChoices,
    describeLiveStatus,
    describeTurnAnnouncement,
    findLiveTurnInHistory,
    highestMessageId,
    liveMatchContext,
    liveTurnId,
    mergeTurns,
    type ActivityBlock,
    type LiveMatchContext,
    type LiveStatus,
    type Turn,
  } from '../transcript';
  import { describeSessionFolder, type FolderChoice } from '../sessionSetup';
  import type {
    ActiveRunState,
    ActivityDetailMode,
    AgentConfig,
    ChatAttachment,
    FavoriteModel,
    HostConfig,
    ModelOptionsResponse,
    ProjectConfig,
    PersistedMessage,
    RunUsage,
    SessionSummary,
    SkillInfo,
  } from '../types';
  import ActivityStream from './ActivityStream.svelte';
  import ApprovalCard from './ApprovalCard.svelte';
  import type { ModelPickerSelection } from '../modelPicker';
  import ModelPicker from './ModelPicker.svelte';
  import SessionAgentControl from './SessionAgentControl.svelte';
  import SessionFolderControl from './SessionFolderControl.svelte';
  import SlashPalette from './SlashPalette.svelte';

  interface Props {
    session: SessionSummary;
    hostName: string;
    activeRun: ActiveRunState | null;
    historyVersion: number;
    lastUsage: RunUsage | null;
    /** How much agent activity the transcript lists (Settings, Appearance). */
    activityDetail?: ActivityDetailMode;
    draft: string;
    attachments: ChatAttachment[];
    skills: SkillInfo[];
    loadingSkills: boolean;
    modelOptions: ModelOptionsResponse | null;
    loadingModelOptions: boolean;
    /** The reasoning effort chosen for this session; none reads as the default level. */
    reasoningEffort?: string | null;
    /** The roster the agent and folder controls beside the composer choose from. */
    hosts: HostConfig[];
    agents: AgentConfig[];
    projects: ProjectConfig[];
    /** Folders of recent sessions on this session's host, offered by the folder control. */
    recentFolders?: FolderChoice[];
    /** A new session whose folder was not chosen and follows its agent's default. */
    folderAuto?: boolean;
    /** True when this session was just opened as a new one: the cursor goes to the composer. */
    focusComposer?: boolean;
    /** Called once the composer took the cursor, so the request is not repeated. */
    onComposerFocused?: () => void;
    /** Change the agent of a session that has not sent its first message. */
    onSelectAgent: (agentId: string) => void;
    /** Change the folder of such a session; `null` hands it back to the agent's default. */
    onSelectFolder: (path: string | null) => void;
    onDraftChange: (text: string) => void;
    onAttachmentsChange: (items: ChatAttachment[]) => void;
    onSend: (text: string, attachments: ChatAttachment[]) => Promise<void>;
    onSteer: (text: string) => Promise<void>;
    onStop: () => Promise<void>;
    onApprove: (choice: string) => Promise<void>;
    onDismissRun: () => void;
    /** `null` (a new session only) means the agent's own default model. */
    onSelectModel: (
      selection: { provider: string; model: string; reasoningEffort?: string } | null,
    ) => Promise<void>;
    onRefreshModels: () => void;
    favoriteModels: FavoriteModel[];
    onToggleFavoriteModel: (fav: FavoriteModel) => Promise<void>;
    onNewSession: () => void;
    onForkSession: () => Promise<void>;
    onRenameSession: (title: string) => Promise<void>;
    onHistoryLoaded?: () => void;
  }

  let {
    session,
    hostName,
    activeRun,
    historyVersion,
    lastUsage,
    activityDetail = 'compact',
    draft,
    attachments,
    skills,
    loadingSkills,
    modelOptions,
    loadingModelOptions,
    reasoningEffort = null,
    hosts,
    agents,
    projects,
    recentFolders = [],
    folderAuto = false,
    focusComposer = false,
    onComposerFocused,
    onSelectAgent,
    onSelectFolder,
    onDraftChange,
    onAttachmentsChange,
    onSend,
    onSteer,
    onStop,
    onApprove,
    onDismissRun,
    onSelectModel,
    onRefreshModels,
    favoriteModels,
    onToggleFavoriteModel,
    onNewSession,
    onForkSession,
    onRenameSession,
    onHistoryLoaded,
  }: Props = $props();

  let messages = $state<PersistedMessage[]>([]);
  let loadingHistory = $state(false);
  let historyError = $state<string | null>(null);

  let modelPickerOpen = $state(false);
  let savingModel = $state(false);
  let modelError = $state<string | null>(null);

  let sending = $state(false);
  let pendingSend = $state<{
    sessionKey: string;
    text: string;
    attachments: ChatAttachment[];
    startedAtMs: number;
  } | null>(null);
  let manualRefreshTick = $state(0);
  let steering = $state(false);
  let stopping = $state(false);
  let approving = $state(false);
  let composerError = $state<string | null>(null);
  let dragActive = $state(false);

  let slashIndex = $state(0);
  let transcriptEl = $state<HTMLDivElement | null>(null);
  let textareaEl = $state<HTMLTextAreaElement | null>(null);
  let fileInputEl = $state<HTMLInputElement | null>(null);
  let pinnedToBottom = $state(true);

  const isRunning = $derived(activeRun !== null && !isRunTerminal(activeRun.status));
  /** The session's model as assistive technology reads it on the composer's model button. */
  const composerModelName = $derived.by(() => {
    const model = activeRun?.servedModel ?? session.model;
    if (!model) return 'default';
    return modelAccessibleName(model, { provider: activeRun?.servedProvider ?? session.provider });
  });
  const needsAutoFork = $derived(!isWritableApiSession(session));

  // Agent and folder can be chosen until the session exists on a gateway.
  const setupEditable = $derived(Boolean(session.localOnly) && !sending);
  const sessionAgent = $derived(agents.find((a) => a.id === session.agentId) ?? null);
  const sessionHost = $derived(hosts.find((h) => h.id === session.hostId) ?? null);
  const folderView = $derived(describeSessionFolder(session, { folderAuto }));

  // Opening a new session puts the cursor in the composer.
  $effect(() => {
    if (!focusComposer) return;
    void tick().then(() => {
      textareaEl?.focus();
      onComposerFocused?.();
    });
  });
  const projectBadge = $derived(getProjectBadgeInfo(session));

  const slashQuery = $derived(extractSlashQuery(draft));
  const slashItems = $derived(
    slashQuery !== null ? filterSlashItems(slashQuery, skills) : ([] as SlashItem[]),
  );
  const showSlashPalette = $derived(slashQuery !== null && !isRunning);

  $effect(() => {
    if (slashIndex >= slashItems.length) {
      slashIndex = 0;
    }
  });

  // Clear transient composer/model UI errors whenever switching to another session
  let lastSessionKey = $state<string | null>(null);
  $effect(() => {
    const key = `${session.agentId}:${session.id}`;
    if (lastSessionKey !== null && lastSessionKey !== key) {
      composerError = null;
      modelError = null;
      modelPickerOpen = false;
      dragActive = false;
      foldChoices = {};
      expandedItems = {};
    }
    lastSessionKey = key;
  });

  // The history depends on which session is shown, not on the summary object: that object is
  // replaced on every stream event of a running turn (status, counts, title), and reading it
  // directly here would fetch the whole history again each time.
  const historyAgentId = $derived(session.agentId);
  const historySessionId = $derived(session.id);
  const historyLocalOnly = $derived(Boolean(session.localOnly));

  // Load persisted messages whenever session or historyVersion changes
  $effect(() => {
    const aid = historyAgentId;
    const sid = historySessionId;
    const _ver = historyVersion;
    const _manual = manualRefreshTick;
    // A new session that has not been created on the gateway yet has no history to load.
    if (historyLocalOnly) {
      messages = [];
      loadingHistory = false;
      historyError = null;
      return;
    }
    let cancelled = false;
    loadingHistory = true;
    historyError = null;
    const loadKey = `${aid}:${sid}`;

    getSessionMessages(aid, sid, 200)
      .then((res) => {
        if (cancelled) return;
        const raw = res as { data?: PersistedMessage[]; messages?: PersistedMessage[] };
        messages = raw?.data ?? raw?.messages ?? [];
        // Opening a session starts at its end. Reloading the session in view (after a
        // turn, or with Refresh) keeps the reading position.
        const firstLoad = loadedSessionKey !== loadKey;
        loadedSessionKey = loadKey;
        if (firstLoad) pinnedToBottom = true;
        onHistoryLoaded?.();
        tick().then(() => scrollToBottom(firstLoad));
      })
      .catch((err) => {
        if (cancelled) return;
        historyError = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (!cancelled) loadingHistory = false;
      });

    return () => {
      cancelled = true;
    };
  });

  // --- Transcript model: stored turns plus the turn in progress, in one structure ---

  /** The user's own open or closed choice per activity block; it always wins. */
  let foldChoices = $state<Record<string, boolean>>({});
  /** Activity lines whose details are shown, by line id. */
  let expandedItems = $state<Record<string, boolean>>({});
  let loadedSessionKey: string | null = null;

  // Highest stored message id at the moment a message was sent, and the same per run. It
  // tells a stored copy of the running turn apart from an earlier, identical message.
  let sendAnchor: { sessionKey: string; id: number | null } | null = null;
  const anchorByRun = new Map<string, number | null>();

  const viewKey = $derived(`${session.agentId}:${session.id}`);
  const historyTurns = $derived(buildHistoryTurns(messages));
  const pendingTurn = $derived(
    !activeRun && pendingSend && pendingSend.sessionKey === viewKey
      ? buildPendingTurn(pendingSend.text, pendingSend.attachments, pendingSend.startedAtMs)
      : null,
  );
  const liveTurn = $derived(activeRun ? buildLiveTurn(activeRun) : pendingTurn);
  const liveContext = $derived.by((): LiveMatchContext | null => {
    if (!activeRun) return null;
    if (!anchorByRun.has(activeRun.runId)) {
      anchorByRun.set(
        activeRun.runId,
        sendAnchor && sendAnchor.sessionKey === activeRun.sessionKey ? sendAnchor.id : null,
      );
    }
    return liveMatchContext(activeRun, anchorByRun.get(activeRun.runId) ?? null, messages);
  });
  const turns = $derived(mergeTurns(historyTurns, liveTurn, liveContext));
  const liveRunning = $derived(liveTurn !== null && liveTurn.outcome === 'running');
  const liveStatus = $derived.by((): LiveStatus | null => {
    if (!liveRunning) return null;
    if (activeRun) return describeLiveStatus(activeRun);
    return {
      label: 'Sending',
      detail: 'waiting for the gateway to accept the turn',
      needsInput: false,
    };
  });
  /** Read out by screen readers when the state of the turn in progress changes. */
  const announcement = $derived(describeTurnAnnouncement(activeRun ? liveTurn : null));

  // Once a run has ended and its turn comes from stored messages, the user's fold choices
  // for the live turn move over to the stored turn, so nothing folds or unfolds by itself.
  let lastLive: { turnId: string; context: LiveMatchContext } | null = null;
  $effect(() => {
    const context = liveContext;
    const stored = historyTurns;
    if (activeRun && context) {
      lastLive = { turnId: liveTurnId(activeRun.runId), context };
      return;
    }
    if (!lastLive) return;
    const index = findLiveTurnInHistory(stored, lastLive.context);
    if (index === -1) return;
    const from = lastLive.turnId;
    lastLive = null;
    foldChoices = carryFoldChoices(untrack(() => foldChoices), from, stored[index].id);
  });

  /** Whether a block is the place for the running turn's status line. */
  function isLiveTail(turn: Turn, blockIndex: number): boolean {
    return turn === liveTurn && liveRunning && blockIndex === turn.blocks.length - 1;
  }

  /** A running turn whose last block is not activity gets the status line on its own. */
  function tailBlock(turn: Turn): ActivityBlock | null {
    if (turn !== liveTurn || !liveRunning) return null;
    const last = turn.blocks[turn.blocks.length - 1];
    if (last && last.kind === 'activity') return null;
    return { kind: 'activity', id: `${turn.id}/tail`, items: [], state: 'running', durationSec: null };
  }

  /** Whether a reply bubble is the first one of its turn (it carries the agent's name). */
  function isFirstReply(turn: Turn, blockIndex: number): boolean {
    for (let i = 0; i < blockIndex; i += 1) {
      if (turn.blocks[i].kind === 'reply') return false;
    }
    return true;
  }

  function setFoldChoice(blockId: string, open: boolean) {
    foldChoices = { ...foldChoices, [blockId]: open };
    // The click changed the height below the clicked line; see where that leaves us.
    void tick().then(handleTranscriptScroll);
  }

  function toggleItem(id: string) {
    const next = { ...expandedItems };
    if (next[id]) delete next[id];
    else next[id] = true;
    expandedItems = next;
    void tick().then(handleTranscriptScroll);
  }

  // Keep the end in view while the turn grows, unless the user has scrolled up.
  $effect(() => {
    const _turns = turns;
    const _approval = activeRun?.pendingApproval?.requestId ?? '';
    if (pinnedToBottom) {
      tick().then(() => scrollToBottom(false));
    }
  });

  function scrollToBottom(force: boolean) {
    if (!transcriptEl) return;
    if (force || pinnedToBottom) {
      transcriptEl.scrollTop = transcriptEl.scrollHeight;
    }
  }

  function handleTranscriptScroll() {
    if (!transcriptEl) return;
    const gap = transcriptEl.scrollHeight - transcriptEl.scrollTop - transcriptEl.clientHeight;
    pinnedToBottom = gap < 96;
  }

  async function handleTranscriptClick(e: MouseEvent) {
    const target = e.target as HTMLElement | null;
    const btn = target?.closest('button.iris-code-copy') as HTMLButtonElement | null;
    if (!btn) return;
    const encoded = btn.dataset.copyCode;
    if (!encoded) return;
    try {
      await navigator.clipboard.writeText(decodeURIComponent(encoded));
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => {
        btn.textContent = prev ?? 'Copy';
      }, 1400);
    } catch {
      // Clipboard denied
    }
  }

  const displayUsage = $derived(activeRun?.usage ?? lastUsage);

  function formatTokens(n?: number): string {
    if (!n || n <= 0) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  }

  // 7 MB raw stays under the gateway's 10 MB JSON body limit after base64 expansion (~1.33x)
  const MAX_IMAGE_BYTES = 7 * 1024 * 1024;
  const MAX_TEXT_BYTES = 256 * 1024;
  const TEXT_EXT_RE = /\.(txt|md|markdown|json|ya?ml|toml|xml|csv|tsv|log|ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|c|cpp|h|hpp|cs|rb|php|sh|bash|zsh|ps1|sql|html|css|svelte|vue|env\.example|ini|cfg)$/i;

  async function addFiles(fileList: FileList | File[]) {
    composerError = null;
    const files = Array.from(fileList);
    if (files.length === 0) return;

    const next = [...attachments];
    for (const file of files) {
      if (file.type.startsWith('image/')) {
        if (file.size > MAX_IMAGE_BYTES) {
          composerError = `Image "${file.name}" exceeds 7 MB limit (10 MB encoded gateway cap).`;
          continue;
        }
        const dataUrl = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? ''));
          reader.onerror = () => reject(reader.error ?? new Error('Failed to read image'));
          reader.readAsDataURL(file);
        });
        next.push({
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'image',
          name: file.name || 'pasted-image.png',
          mimeType: file.type,
          size: file.size,
          data: dataUrl,
        });
      } else if (file.type.startsWith('text/') || TEXT_EXT_RE.test(file.name)) {
        if (file.size > MAX_TEXT_BYTES) {
          composerError = `Text file "${file.name}" exceeds 256 KB limit.`;
          continue;
        }
        const text = await file.text();
        next.push({
          id: `att-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          kind: 'text',
          name: file.name,
          mimeType: file.type || 'text/plain',
          size: file.size,
          data: text,
        });
      } else {
        composerError = `Unsupported attachment "${file.name}" (attach images or text/code files).`;
      }
    }
    onAttachmentsChange(next);
  }

  function removeAttachment(id: string) {
    onAttachmentsChange(attachments.filter((a) => a.id !== id));
  }

  function handlePaste(e: ClipboardEvent) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const imageFiles: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === 'file' && item.type.startsWith('image/')) {
        const f = item.getAsFile();
        if (f) imageFiles.push(f);
      }
    }
    if (imageFiles.length > 0) {
      e.preventDefault();
      addFiles(imageFiles);
    }
  }

  function handleDrop(e: DragEvent) {
    e.preventDefault();
    dragActive = false;
    if (e.dataTransfer?.files?.length) {
      addFiles(e.dataTransfer.files);
    }
  }

  function applySlashItem(item: SlashItem) {
    if (item.kind === 'command') {
      if (item.name === 'title') {
        onDraftChange('/title ');
      } else {
        onDraftChange(`/${item.name}`);
        // Execute parameterless commands immediately when picked
        void executeBuiltin(`/${item.name}`);
      }
    } else {
      onDraftChange(`/${item.name} `);
    }
    textareaEl?.focus();
  }

  async function executeBuiltin(text: string): Promise<boolean> {
    const parsed = parseBuiltinCommand(text);
    if (!parsed) return false;

    onDraftChange('');
    composerError = null;
    switch (parsed.command) {
      case 'new':
        onNewSession();
        return true;
      case 'model':
        modelPickerOpen = true;
        return true;
      case 'fork':
        await onForkSession();
        return true;
      case 'stop':
        if (isRunning) {
          await handleStop();
        } else {
          composerError = 'No active run to stop.';
        }
        return true;
      case 'title':
        await onRenameSession(parsed.title);
        return true;
    }
  }

  async function handleSubmit() {
    composerError = null;
    const trimmed = draft.trim();
    if (!trimmed && attachments.length === 0) return;

    // Built-in Iris commands work even while idle or running (/stop)
    if (attachments.length === 0 && parseBuiltinCommand(trimmed)) {
      try {
        await executeBuiltin(trimmed);
      } catch (err) {
        composerError = err instanceof Error ? err.message : String(err);
      }
      return;
    }

    if (isRunning) {
      if (!trimmed) return;
      steering = true;
      try {
        await onSteer(trimmed);
        onDraftChange('');
      } catch (err) {
        composerError = err instanceof Error ? err.message : String(err);
      } finally {
        steering = false;
      }
      return;
    }

    const originKey = `${session.agentId}:${session.id}`;
    sending = true;
    const currentAttachments = [...attachments];
    pendingSend = {
      sessionKey: originKey,
      text: trimmed,
      attachments: currentAttachments,
      startedAtMs: Date.now(),
    };
    // Stored messages with a higher id than this were written after the send.
    sendAnchor = { sessionKey: originKey, id: highestMessageId(messages) };
    try {
      onDraftChange('');
      onAttachmentsChange([]);
      pinnedToBottom = true;
      void tick().then(() => scrollToBottom(true));
      await onSend(trimmed, currentAttachments);
    } catch (err) {
      // Only restore draft/error if the user is still viewing the same session
      if (`${session.agentId}:${session.id}` === originKey) {
        onDraftChange(trimmed);
        onAttachmentsChange(currentAttachments);
        composerError = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (pendingSend?.sessionKey === originKey) {
        pendingSend = null;
      }
      sending = false;
    }
  }

  async function handleStop() {
    stopping = true;
    composerError = null;
    try {
      await onStop();
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      stopping = false;
    }
  }

  async function handleApprovalResponse(choice: string) {
    approving = true;
    composerError = null;
    try {
      await onApprove(choice);
    } catch (err) {
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
      approving = false;
    }
  }

  async function handleModelSelection(selection: ModelPickerSelection | null) {
    // Only a new session offers the "agent default" row; an existing one always has a model.
    if (!selection && !session.localOnly) return;
    savingModel = true;
    modelError = null;
    try {
      await onSelectModel(selection);
    } catch (err) {
      modelError = err instanceof Error ? err.message : String(err);
      throw err;
    } finally {
      savingModel = false;
    }
  }

  async function handleToggleFavorite(fav: FavoriteModel) {
    modelError = null;
    try {
      await onToggleFavoriteModel(fav);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      modelError = `Could not save favorites: ${reason}`;
    }
  }

  // The agent and folder controls take the look of the model picker's trigger beside them.
  const SETUP_TRIGGER_CLASS =
    'iris-control inline-flex min-w-0 max-w-40 shrink items-center gap-1 px-2 py-1 text-scaled-[11px]';
  const SETUP_TRIGGER_OPEN_CLASS =
    'iris-control-active inline-flex min-w-0 max-w-40 shrink items-center gap-1 px-2 py-1 text-scaled-[11px]';
  const SETUP_FIXED_CLASS =
    'inline-flex min-w-0 max-w-40 shrink cursor-default items-center gap-1 px-1.5 py-1 text-scaled-[11px] iris-muted';

  function handleComposerKeydown(e: KeyboardEvent) {
    if (showSlashPalette && slashItems.length > 0) {
      if (matchesShortcut(e, 'slash.next')) {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % slashItems.length;
        return;
      }
      if (matchesShortcut(e, 'slash.previous')) {
        e.preventDefault();
        slashIndex = (slashIndex - 1 + slashItems.length) % slashItems.length;
        return;
      }
      if (matchesShortcut(e, 'slash.complete')) {
        e.preventDefault();
        applySlashItem(slashItems[slashIndex]);
        return;
      }
      if (matchesShortcut(e, 'slash.accept')) {
        // If user typed an exact built-in command like `/model`, let submit run it; otherwise pick highlighted item
        if (!parseBuiltinCommand(draft)) {
          e.preventDefault();
          applySlashItem(slashItems[slashIndex]);
          return;
        }
      }
      if (matchesShortcut(e, 'slash.dismiss')) {
        e.preventDefault();
        onDraftChange('');
        return;
      }
    }

    if (matchesShortcut(e, 'composer.send')) {
      e.preventDefault();
      void handleSubmit();
    }
  }
</script>

<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="relative flex min-h-0 flex-1 flex-col"
  ondragover={(e) => {
    e.preventDefault();
    dragActive = true;
  }}
  ondragleave={(e) => {
    if (e.currentTarget === e.target) dragActive = false;
  }}
  ondrop={handleDrop}
>
  {#if dragActive}
    <div class="iris-drag-overlay pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-xl text-sm font-medium">
      Drop images or text/code files to attach
    </div>
  {/if}

  <!-- Session Top Header Bar -->
  <div class="iris-chat-header flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-2">
    <div class="min-w-0 flex-1">
      <div class="flex items-center gap-2">
        {#if session.titlePending}
          <!-- The name is being written: a quiet placeholder, never a truncated prompt. -->
          <h1 class="iris-title-naming truncate text-sm italic iris-dim" data-title-state="naming">
            <span class="sr-only">Naming this session</span>
            <span aria-hidden="true">{session.title}</span>
          </h1>
        {:else}
          <h1 class="truncate text-sm font-semibold iris-ink">{session.title}</h1>
        {/if}
        {#if session.pinned}
          <span class="text-xs" style="color: var(--warn);" title="Pinned">★</span>
        {/if}
        {#if isRunning}
          <span
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-scaled-[10px] font-medium {activeRun?.status === 'waiting_for_approval'
              ? 'iris-tint-warn'
              : 'iris-tint-accent'}"
          >
            <span
              class="h-1.5 w-1.5 animate-pulse rounded-full {activeRun?.status === 'waiting_for_approval'
                ? 'iris-dot-warn-glow'
                : 'iris-dot-accent'}"
            ></span>
            {activeRun?.status === 'waiting_for_approval' ? 'Needs Approval' : 'Streaming'}
          </span>
        {/if}
      </div>
      <div class="mt-1 flex flex-wrap items-center gap-1.5 text-scaled-[11px] iris-muted">
        <span
          class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium"
          style="background-color: {session.agentColor}24; color: {session.agentColor}; box-shadow: inset 0 0 0 1px {session.agentColor}44;"
        >
          {session.agentName}
        </span>
        <span class="iris-pill px-2 py-0.5 text-scaled-[10.5px] iris-muted">{hostName}</span>
        <span
          class="iris-pill inline-flex items-center gap-1 px-2 py-0.5 text-scaled-[10.5px] {projectBadge.inferred
            ? 'iris-muted opacity-85'
            : 'iris-text'}"
          style={projectBadge.inferred ? 'border: 1px dashed var(--glass-hairline-strong);' : ''}
          title={projectBadge.tooltip}
        >
          <span>{projectBadge.name}</span>
          {#if projectBadge.inferred}
            <span class="text-scaled-[9.5px] italic iris-dim">inferred</span>
          {/if}
        </span>
        {#if session.gitBranch}
          <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10.5px] iris-muted">
            {session.gitBranch}
          </span>
        {/if}
      </div>
    </div>

    <div class="flex items-center gap-2 text-scaled-[11px] iris-dim">
      {#if displayUsage && (displayUsage.total_tokens || displayUsage.input_tokens)}
        <div
          class="iris-pill px-2.5 py-0.5 font-mono text-scaled-[10px] iris-muted"
          title="Last turn tokens (input / output / cache read)"
        >
          {formatTokens(displayUsage.input_tokens)} in · {formatTokens(displayUsage.output_tokens)} out
          {#if displayUsage.cache_read_tokens}
            · {formatTokens(displayUsage.cache_read_tokens)} cache
          {/if}
        </div>
      {/if}

      {#if !session.localOnly}
        <button
          type="button"
          class="iris-control px-2.5 py-1 text-scaled-[11px]"
          disabled={loadingHistory}
          onclick={() => {
            manualRefreshTick += 1;
          }}
          title="Reload session transcript"
        >
          {loadingHistory ? 'Refreshing…' : 'Refresh'}
        </button>
        <button
          type="button"
          class="iris-control px-2.5 py-1 text-scaled-[11px]"
          onclick={() => void onForkSession()}
          title="Fork session (/fork)"
        >
          Fork
        </button>
      {/if}
      <div class="text-right font-mono text-scaled-[10px] iris-dim">
        <div>{session.messageCount} msgs</div>
        <div>{formatRelativeTime(session.updatedAt)}</div>
      </div>
    </div>
  </div>

  <!-- Transcript Scroll Container -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    bind:this={transcriptEl}
    class="iris-chat-scroll-gutter relative flex-1 overflow-y-auto bg-transparent py-4"
    data-zoom-scroll="follow"
    data-transcript-scroll
    onscroll={handleTranscriptScroll}
    onclick={handleTranscriptClick}
  >
    {#if loadingHistory && messages.length === 0 && !liveTurn}
      <div class="iris-chat-column space-y-3">
        {#each [1, 2, 3] as _}
          <div class="iris-skeleton h-16 animate-pulse rounded-xl"></div>
        {/each}
      </div>
    {:else if historyError}
      <div class="iris-tint-err iris-chat-column rounded-xl p-3 text-xs">
        Failed to load messages: {historyError}
      </div>
    {:else if turns.length === 0}
      <div class="iris-card mx-auto mt-12 max-w-md p-6 text-center text-xs iris-muted">
        <p class="font-medium iris-ink">Fresh session with {session.agentName}</p>
        <p class="mt-1.5 leading-relaxed iris-dim">
          Send a message below, type <code class="iris-accent-ink">/</code> for this agent's skills and commands, or paste/drop screenshots directly into the composer.
        </p>
      </div>
    {:else}
      <!-- A turn is: the user's bubble, an unboxed activity stream, the reply bubble. Stored
           turns and the turn in progress are the same structure and render the same way. -->
      <div class="iris-chat-column space-y-4" data-zoom-anchors>
        {#each turns as turn (turn.id)}
          {@const tail = tailBlock(turn)}
          <div class="space-y-2.5" data-turn={turn.id} data-turn-outcome={turn.outcome}>
            {#each turn.blocks as block, blockIndex (block.id)}
              {#if block.kind === 'user'}
                <div class="iris-card-user {bubbleClass('user')} px-4 py-3 text-scaled-[13px] iris-ink" data-block="user">
                  <div class="mb-1 text-right text-scaled-[10px] font-semibold uppercase tracking-wider iris-accent-ink">
                    {block.steer ? 'You · steer' : 'You'}
                  </div>
                  {#if block.images.length > 0}
                    <div class="mb-2 flex flex-wrap justify-end gap-2">
                      {#each block.images as imgUrl}
                        <img
                          src={imgUrl}
                          alt="User attachment"
                          class="max-h-48 rounded-lg object-contain"
                          style="border: 1px solid var(--glass-hairline-strong);"
                        />
                      {/each}
                    </div>
                  {/if}
                  {#if block.attachments.length > 0}
                    <div class="mb-2 flex flex-wrap justify-end gap-2">
                      {#each block.attachments as att (att.id)}
                        {#if att.kind === 'image'}
                          <img
                            src={att.data}
                            alt={att.name}
                            class="max-h-36 rounded-lg object-contain"
                            style="border: 1px solid var(--glass-hairline-strong);"
                          />
                        {:else}
                          <span class="iris-pill px-2 py-0.5 font-mono text-scaled-[10.5px]">
                            📄 {att.name}
                          </span>
                        {/if}
                      {/each}
                    </div>
                  {/if}
                  {#if block.text}
                    <div class="whitespace-pre-wrap break-words leading-relaxed">{block.text}</div>
                  {/if}
                </div>
              {:else if block.kind === 'reply'}
                {@const bubbleWidth = assistantBubbleWidth({
                  text: block.text,
                  hasImages: block.images.length > 0,
                  streaming: turn.live && turn.outcome === 'running',
                })}
                <div class="iris-card {bubbleClass('assistant', bubbleWidth)} px-4 py-3 text-scaled-[13px] iris-text" data-block="reply">
                  {#if isFirstReply(turn, blockIndex) || block.roleLabel}
                    <div class="mb-1.5 flex items-center justify-between gap-3 text-scaled-[10px] font-semibold uppercase tracking-wider iris-dim">
                      <span>{block.roleLabel ?? session.agentName}</span>
                      {#if block.tokenCount}
                        <span class="font-mono font-normal iris-dim">{block.tokenCount} tok</span>
                      {/if}
                    </div>
                  {/if}
                  {#if block.text}
                    <div class="iris-md">
                      {@html renderMarkdown(block.text)}
                    </div>
                  {/if}
                  {#if block.images.length > 0}
                    <div class="mt-2 flex flex-wrap gap-2">
                      {#each block.images as imgUrl}
                        <img
                          src={imgUrl}
                          alt="Assistant attachment"
                          class="max-h-72 rounded-lg object-contain"
                          style="border: 1px solid var(--glass-hairline-strong);"
                        />
                      {/each}
                    </div>
                  {/if}
                </div>
              {:else}
                <ActivityStream
                  {block}
                  mode={activityDetail}
                  choice={foldChoices[block.id]}
                  {expandedItems}
                  live={isLiveTail(turn, blockIndex) && liveStatus && turn.startedAtMs !== null
                    ? { status: liveStatus, startedAtMs: turn.startedAtMs }
                    : null}
                  onToggle={(open) => setFoldChoice(block.id, open)}
                  onToggleItem={toggleItem}
                />
              {/if}
            {/each}

            {#if tail && liveStatus && turn.startedAtMs !== null}
              <ActivityStream
                block={tail}
                mode={activityDetail}
                choice={undefined}
                {expandedItems}
                live={{ status: liveStatus, startedAtMs: turn.startedAtMs }}
                onToggle={() => {}}
                onToggleItem={toggleItem}
              />
            {/if}

            {#if activeRun && turn === liveTurn}
              {#if activeRun.pendingSteer}
                <div class="iris-tint-warn flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-xs">
                  <span class="truncate">Undelivered steer: "{activeRun.pendingSteer}"</span>
                  <button
                    type="button"
                    class="iris-btn-warn shrink-0 px-2 py-0.5 text-scaled-[11px]"
                    onclick={() => {
                      onDraftChange(activeRun.pendingSteer ?? '');
                      textareaEl?.focus();
                    }}
                  >
                    Restore to composer
                  </button>
                </div>
              {/if}
              {#if isRunTerminal(activeRun.status) && (activeRun.status !== 'completed' || activeRun.pendingSteer)}
                <div class="flex justify-end">
                  <button
                    type="button"
                    class="iris-wash-hover rounded px-1.5 py-0.5 text-scaled-[10.5px] iris-dim"
                    title="Clear this notice; the turn stays in the transcript"
                    onclick={onDismissRun}
                  >
                    Dismiss
                  </button>
                </div>
              {/if}
            {/if}
          </div>
        {/each}
      </div>
    {/if}

    <!-- State changes of the turn in progress, for screen readers. Lines and the timer
         are not announced. -->
    <div class="sr-only" role="status" aria-live="polite">{announcement}</div>

    {#if !pinnedToBottom}
      <button
        type="button"
        class="iris-pill sticky bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 text-scaled-[11px]"
        onclick={() => {
          pinnedToBottom = true;
          scrollToBottom(true);
        }}
      >
        ↓ Jump to latest
      </button>
    {/if}
  </div>

  <!-- Inline Tool Approval Card (docked right above composer) -->
  {#if activeRun?.pendingApproval}
    <ApprovalCard
      approval={activeRun.pendingApproval}
      submitting={approving}
      onRespond={handleApprovalResponse}
    />
  {/if}

  <!-- Composer Area -->
  <div class="iris-chat-static-gutter shrink-0 bg-transparent pb-3.5 pt-2">
    <div class="iris-chat-column relative">
      {#if showSlashPalette}
        <SlashPalette
          items={slashItems}
          selectedIndex={slashIndex}
          {loadingSkills}
          onSelect={applySlashItem}
          onHover={(i) => (slashIndex = i)}
        />
      {/if}

      {#if needsAutoFork && !isRunning}
        <div class="iris-card-subtle mb-2 flex items-center justify-between gap-2 px-3 py-1.5 text-scaled-[11px] iris-muted">
          <span>
            Originated in <code class="iris-ink">{session.source}</code> (read-only over :8642) — sending a message will automatically fork it into an Iris session with full history.
          </span>
        </div>
      {/if}

      {#if composerError}
        <div class="iris-tint-err mb-2 flex items-center justify-between rounded-lg px-3 py-1.5 text-xs">
          <span>{composerError}</span>
          <button
            type="button"
            class="iris-wash-hover rounded px-1.5"
            onclick={() => (composerError = null)}
          >
            ×
          </button>
        </div>
      {/if}

      <!-- Attachment Previews -->
      {#if attachments.length > 0}
        <div class="mb-2 flex flex-wrap gap-2">
          {#each attachments as att (att.id)}
            <div class="iris-pill relative flex items-center gap-1.5 px-2.5 py-1 text-xs">
              {#if att.kind === 'image'}
                <img src={att.data} alt={att.name} class="h-7 w-7 rounded object-cover" />
              {:else}
                <span class="iris-dim">📄</span>
              {/if}
              <span class="max-w-35 truncate text-scaled-[11px] iris-text">{att.name}</span>
              <button
                type="button"
                class="iris-wash-hover rounded px-1 iris-dim"
                onclick={() => removeAttachment(att.id)}
                title="Remove attachment"
              >
                ×
              </button>
            </div>
          {/each}
        </div>
      {/if}

      <div class="iris-composer p-2">
        <textarea
          bind:this={textareaEl}
          value={draft}
          oninput={(e) => onDraftChange((e.currentTarget as HTMLTextAreaElement).value)}
          onkeydown={handleComposerKeydown}
          onpaste={handlePaste}
          rows="2"
          placeholder={isRunning
            ? 'Type course-correction and press Enter to steer this run…'
            : `Message ${session.agentName}… (type / for skills & commands, paste or drop images)`}
          class="max-h-48 w-full resize-y bg-transparent px-2 py-1 text-xs leading-relaxed iris-ink placeholder:opacity-55 focus:outline-none"
        ></textarea>

        <div class="iris-hairline-t mt-1 flex items-center justify-between gap-2 pt-1.5">
          <div class="flex min-w-0 items-center gap-1.5">
            <input
              bind:this={fileInputEl}
              type="file"
              multiple
              accept="image/*,.txt,.md,.json,.yaml,.yml,.ts,.js,.py,.rs,.csv,.log,.sql,.html,.css,.svelte"
              class="hidden"
              onchange={(e) => {
                const input = e.currentTarget as HTMLInputElement;
                if (input.files?.length) {
                  void addFiles(input.files);
                  input.value = '';
                }
              }}
            />
            <button
              type="button"
              class="iris-control shrink-0 whitespace-nowrap px-2 py-1 text-scaled-[11px] disabled:opacity-45"
              onclick={() => fileInputEl?.click()}
              disabled={isRunning}
              title="Attach image or text file"
            >
              + Attach
            </button>
            <!-- Agent, folder and model read as one set. Agent and folder can be changed
                 until the first message is sent; after that they are shown as fixed. -->
            <SessionAgentControl
              {hosts}
              {agents}
              agentId={session.agentId}
              agentName={session.agentName}
              agentColor={session.agentColor}
              editable={setupEditable}
              triggerClass={SETUP_TRIGGER_CLASS}
              triggerOpenClass={SETUP_TRIGGER_OPEN_CLASS}
              fixedClass={SETUP_FIXED_CLASS}
              focusOnClose={() => textareaEl}
              onSelect={onSelectAgent}
            />
            <SessionFolderControl
              view={folderView}
              cwd={session.cwd}
              {folderAuto}
              editable={setupEditable}
              host={sessionHost}
              agentName={session.agentName}
              agentDefault={sessionAgent?.defaultProject?.trim() || null}
              {projects}
              {recentFolders}
              triggerClass={SETUP_TRIGGER_CLASS}
              triggerOpenClass={SETUP_TRIGGER_OPEN_CLASS}
              fixedClass={SETUP_FIXED_CLASS}
              focusOnClose={() => textareaEl}
              onSelect={onSelectFolder}
            />
            <!-- Per-session model picker; the popover opens upward from its trigger -->
            <ModelPicker
              bind:open={modelPickerOpen}
              title="Session Model & Provider"
              activeLabel="active"
              showReasoning
              {reasoningEffort}
              prefer="above"
              defaultOption={session.localOnly
                ? {
                    label: 'Agent default',
                    hint: 'Start on the model the agent is configured to use.',
                    model: modelOptions?.model ?? null,
                    provider: modelOptions?.provider ?? null,
                  }
                : null}
              currentModel={activeRun?.servedModel ?? session.model}
              currentProvider={activeRun?.servedProvider ?? session.provider}
              options={modelOptions}
              favorites={favoriteModels}
              loading={loadingModelOptions}
              saving={savingModel}
              error={modelError}
              placeholder="Default model"
              triggerSize="dense"
              showProvider={false}
              triggerClass="iris-control inline-flex max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px]"
              triggerOpenClass="iris-control-active inline-flex max-w-55 items-center gap-1 px-2 py-1 text-scaled-[11px]"
              triggerAriaLabel="Session model: {session.localOnly && !session.model
                ? 'agent default'
                : composerModelName}. Change model"
              triggerTitle="Change model or reasoning effort for this session (/model)"
              focusOnClose={() => textareaEl}
              onClose={() => (modelError = null)}
              onRefresh={onRefreshModels}
              onToggleFavorite={(fav) => void handleToggleFavorite(fav)}
              onSelect={handleModelSelection}
            />
            <span class="hidden min-w-0 truncate text-scaled-[10px] iris-dim md:inline">
              /skills · /model · /fork · /stop
            </span>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            {#if isRunning}
              <button
                type="button"
                disabled={steering || !draft.trim()}
                class="iris-btn-info px-3 py-1 text-xs font-medium disabled:opacity-40"
                onclick={() => void handleSubmit()}
                title="Inject steering guidance mid-turn"
              >
                {steering ? 'Steering…' : 'Steer'}
              </button>
              <button
                type="button"
                disabled={stopping}
                class="iris-btn-danger px-3 py-1 text-xs font-medium disabled:opacity-50"
                onclick={() => void handleStop()}
                title="Stop active run (/stop)"
              >
                {stopping ? 'Stopping…' : 'Stop'}
              </button>
            {:else}
              <button
                type="button"
                disabled={sending || (!draft.trim() && attachments.length === 0)}
                class="iris-btn-primary whitespace-nowrap px-3.5 py-1 text-xs disabled:opacity-40"
                onclick={() => void handleSubmit()}
              >
                {sending ? 'Sending…' : needsAutoFork ? 'Fork & Send' : 'Send'}
              </button>
            {/if}
          </div>
        </div>
      </div>
    </div>
  </div>
</div>

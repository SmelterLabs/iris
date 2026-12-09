<script lang="ts">
  import { tick } from 'svelte';
  import { assistantBubbleWidth, bubbleClass } from '../chatBubbles';
  import { getSessionMessages } from '../ipc';
  import { renderMarkdown } from '../markdown';
  import { isRunTerminal } from '../runs';
  import { matchesShortcut } from '../shortcuts';
  import {
    formatModelBadge,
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
  import type {
    ActiveRunState,
    ChatAttachment,
    FavoriteModel,
    ModelOptionsResponse,
    PersistedMessage,
    RunUsage,
    SessionSummary,
    SkillInfo,
  } from '../types';
  import ApprovalCard from './ApprovalCard.svelte';
  import type { ModelPickerSelection } from '../modelPicker';
  import ModelPicker from './ModelPicker.svelte';
  import SlashPalette from './SlashPalette.svelte';

  interface Props {
    session: SessionSummary;
    hostName: string;
    activeRun: ActiveRunState | null;
    historyVersion: number;
    lastUsage: RunUsage | null;
    draft: string;
    attachments: ChatAttachment[];
    skills: SkillInfo[];
    loadingSkills: boolean;
    modelOptions: ModelOptionsResponse | null;
    loadingModelOptions: boolean;
    onDraftChange: (text: string) => void;
    onAttachmentsChange: (items: ChatAttachment[]) => void;
    onSend: (text: string, attachments: ChatAttachment[]) => Promise<void>;
    onSteer: (text: string) => Promise<void>;
    onStop: () => Promise<void>;
    onApprove: (choice: string) => Promise<void>;
    onDismissRun: () => void;
    onSelectModel: (selection: {
      provider: string;
      model: string;
      reasoningEffort?: string;
    }) => Promise<void>;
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
    draft,
    attachments,
    skills,
    loadingSkills,
    modelOptions,
    loadingModelOptions,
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
  const needsAutoFork = $derived(!isWritableApiSession(session));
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
    }
    lastSessionKey = key;
  });

  // Load persisted messages whenever session or historyVersion changes
  $effect(() => {
    const aid = session.agentId;
    const sid = session.id;
    const _ver = historyVersion;
    const _manual = manualRefreshTick;
    let cancelled = false;
    loadingHistory = true;
    historyError = null;

    getSessionMessages(aid, sid, 200)
      .then((res) => {
        if (cancelled) return;
        const raw = res as { data?: PersistedMessage[]; messages?: PersistedMessage[] };
        messages = raw?.data ?? raw?.messages ?? [];
        pinnedToBottom = true;
        onHistoryLoaded?.();
        tick().then(() => scrollToBottom(true));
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

  // Keep scrolled to bottom while streaming if user hasn't scrolled up
  $effect(() => {
    const _contentLen = activeRun?.content.length ?? 0;
    const _toolCount = activeRun?.toolCalls.length ?? 0;
    const _approval = activeRun?.pendingApproval?.requestId ?? '';
    if (pinnedToBottom && (_contentLen > 0 || _toolCount > 0 || _approval)) {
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

  function extractMessageParts(content: unknown): { text: string; images: string[] } {
    if (typeof content === 'string') {
      return { text: content, images: [] };
    }
    if (Array.isArray(content)) {
      const texts: string[] = [];
      const images: string[] = [];
      for (const part of content) {
        if (typeof part === 'string') {
          texts.push(part);
        } else if (part && typeof part === 'object') {
          const obj = part as Record<string, unknown>;
          if (typeof obj.text === 'string' && obj.text) {
            texts.push(obj.text);
          } else if (obj.type === 'image_url' && obj.image_url && typeof obj.image_url === 'object') {
            const url = (obj.image_url as { url?: unknown }).url;
            if (typeof url === 'string' && url) images.push(url);
          } else if (obj.type === 'input_image' && typeof obj.image_url === 'string') {
            images.push(obj.image_url);
          }
        }
      }
      return { text: texts.join('\n'), images };
    }
    if (content == null) return { text: '', images: [] };
    return { text: JSON.stringify(content, null, 2), images: [] };
  }

  function formatToolResult(raw: string): { meta: string | null; body: string } {
    const trimmed = raw.trim();
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) {
      return { meta: null, body: raw };
    }
    try {
      const parsed = JSON.parse(trimmed) as Record<string, unknown>;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { meta: null, body: raw };
      }
      const metaParts: string[] = [];
      if (typeof parsed.exit_code === 'number') {
        metaParts.push(`exit ${parsed.exit_code}`);
      }
      if (typeof parsed.cwd === 'string' && parsed.cwd) {
        metaParts.push(parsed.cwd);
      }
      const sections: string[] = [];
      for (const key of ['output', 'stdout', 'stderr', 'error', 'result', 'content'] as const) {
        const val = parsed[key];
        if (typeof val === 'string' && val.length > 0) {
          sections.push(key === 'error' || key === 'stderr' ? `[${key}]\n${val}` : val);
        }
      }
      if (sections.length > 0) {
        return {
          meta: metaParts.length > 0 ? metaParts.join(' · ') : null,
          body: sections.join('\n\n'),
        };
      }
      return { meta: metaParts.length > 0 ? metaParts.join(' · ') : null, body: JSON.stringify(parsed, null, 2) };
    } catch {
      return { meta: null, body: raw };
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
    };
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
    // A session always has a model, so its picker offers no "no selection" row.
    if (!selection) return;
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
        <h1 class="truncate text-sm font-semibold iris-ink">{session.title}</h1>
        {#if session.pinned}
          <span class="text-xs" style="color: var(--warn);" title="Pinned">★</span>
        {/if}
        {#if isRunning}
          <span
            class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-medium {activeRun?.status === 'waiting_for_approval'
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
      <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] iris-muted">
        <span
          class="inline-flex items-center gap-1 rounded-full px-2 py-0.5 font-medium"
          style="background-color: {session.agentColor}24; color: {session.agentColor}; box-shadow: inset 0 0 0 1px {session.agentColor}44;"
        >
          {session.agentName}
        </span>
        <span class="iris-pill px-2 py-0.5 text-[10.5px] iris-muted">{hostName}</span>
        <span
          class="iris-pill inline-flex items-center gap-1 px-2 py-0.5 text-[10.5px] {projectBadge.inferred
            ? 'iris-muted opacity-85'
            : 'iris-text'}"
          style={projectBadge.inferred ? 'border: 1px dashed var(--glass-hairline-strong);' : ''}
          title={projectBadge.tooltip}
        >
          <span>{projectBadge.name}</span>
          {#if projectBadge.inferred}
            <span class="text-[9.5px] italic iris-dim">inferred</span>
          {/if}
        </span>
        {#if session.gitBranch}
          <span class="iris-pill px-2 py-0.5 font-mono text-[10.5px] iris-muted">
            {session.gitBranch}
          </span>
        {/if}
      </div>
    </div>

    <div class="flex items-center gap-2 text-[11px] iris-dim">
      {#if displayUsage && (displayUsage.total_tokens || displayUsage.input_tokens)}
        <div
          class="iris-pill px-2.5 py-0.5 font-mono text-[10px] iris-muted"
          title="Last turn tokens (input / output / cache read)"
        >
          {formatTokens(displayUsage.input_tokens)} in · {formatTokens(displayUsage.output_tokens)} out
          {#if displayUsage.cache_read_tokens}
            · {formatTokens(displayUsage.cache_read_tokens)} cache
          {/if}
        </div>
      {/if}

      <button
        type="button"
        class="iris-control px-2.5 py-1 text-[11px]"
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
        class="iris-control px-2.5 py-1 text-[11px]"
        onclick={() => void onForkSession()}
        title="Fork session (/fork)"
      >
        Fork
      </button>
      <div class="text-right font-mono text-[10px] iris-dim">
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
    onscroll={handleTranscriptScroll}
    onclick={handleTranscriptClick}
  >
    {#if loadingHistory && messages.length === 0}
      <div class="iris-chat-column space-y-3">
        {#each [1, 2, 3] as _}
          <div class="iris-skeleton h-16 animate-pulse rounded-xl"></div>
        {/each}
      </div>
    {:else if historyError}
      <div class="iris-tint-err iris-chat-column rounded-xl p-3 text-xs">
        Failed to load messages: {historyError}
      </div>
    {:else if messages.length === 0 && !activeRun && !(pendingSend && pendingSend.sessionKey === `${session.agentId}:${session.id}`)}
      <div class="iris-card mx-auto mt-12 max-w-md p-6 text-center text-xs iris-muted">
        <p class="font-medium iris-ink">Fresh session with {session.agentName}</p>
        <p class="mt-1.5 leading-relaxed iris-dim">
          Send a message below, type <code class="iris-accent-ink">/</code> for this agent's skills and commands, or paste/drop screenshots directly into the composer.
        </p>
      </div>
    {:else}
      <div class="iris-chat-column space-y-3.5">
        {#each messages as msg, idx (msg.id ?? idx)}
          {@const role = msg.role ?? 'unknown'}
          {@const parts = extractMessageParts(msg.content)}
          {@const reasoning = msg.reasoning || msg.reasoning_content}

          {#if role === 'tool'}
            {@const formattedTool = formatToolResult(parts.text)}
            <details class="iris-card-subtle px-3 py-1.5 text-xs iris-muted">
              <summary class="cursor-pointer select-none font-mono text-[11px] iris-dim hover:opacity-100">
                Tool result · <span class="iris-text">{msg.tool_name ?? 'tool'}</span>
                {#if formattedTool.meta}
                  <span class="ml-1.5 text-[10px] opacity-75">({formattedTool.meta})</span>
                {/if}
              </summary>
              <pre class="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] iris-text">{formattedTool.body}</pre>
            </details>
          {:else if role === 'user'}
            <div class="iris-card-user {bubbleClass('user')} px-4 py-3 text-[13px] iris-ink">
              <div class="mb-1 text-right text-[10px] font-semibold uppercase tracking-wider iris-accent-ink">
                You
              </div>
              {#if parts.images.length > 0}
                <div class="mb-2 flex flex-wrap justify-end gap-2">
                  {#each parts.images as imgUrl}
                    <img
                      src={imgUrl}
                      alt="User attachment"
                      class="max-h-48 rounded-lg object-contain"
                      style="border: 1px solid var(--glass-hairline-strong);"
                    />
                  {/each}
                </div>
              {/if}
              {#if parts.text}
                <div class="whitespace-pre-wrap break-words leading-relaxed">{parts.text}</div>
              {/if}
            </div>
          {:else}
            {@const bubbleWidth = assistantBubbleWidth({
              text: parts.text,
              hasExpandable: Boolean(reasoning) || Boolean(msg.tool_calls?.length),
              hasImages: parts.images.length > 0,
            })}
            <div class="iris-card {bubbleClass('assistant', bubbleWidth)} px-4 py-3 text-[13px] iris-text">
              <div class="mb-1.5 flex items-center justify-between gap-3 text-[10px] font-semibold uppercase tracking-wider iris-dim">
                <span>{role === 'assistant' ? session.agentName : role}</span>
                {#if msg.token_count}
                  <span class="font-mono font-normal iris-dim">{msg.token_count} tok</span>
                {/if}
              </div>

              {#if reasoning}
                <details class="iris-card-subtle mb-2.5 px-3 py-1.5 text-xs">
                  <summary class="cursor-pointer select-none text-[11px] iris-muted">
                    Thinking / Reasoning
                  </summary>
                  <div class="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed iris-dim">
                    {reasoning}
                  </div>
                </details>
              {/if}

              {#if msg.tool_calls && msg.tool_calls.length > 0}
                <div class="mb-2.5 space-y-1">
                  {#each msg.tool_calls as tc, tcIdx (tc.id ?? tcIdx)}
                    {@const tcName = tc.function?.name ?? tc.name ?? 'tool_call'}
                    {@const tcArgs = tc.function?.arguments ?? (tc.arguments ? JSON.stringify(tc.arguments) : '')}
                    <details class="iris-card-subtle px-2.5 py-1 text-[11px]">
                      <summary class="cursor-pointer select-none font-mono iris-text">
                        ⚡ {tcName}
                      </summary>
                      {#if tcArgs}
                        <pre class="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] iris-dim">{tcArgs}</pre>
                      {/if}
                    </details>
                  {/each}
                </div>
              {/if}

              {#if parts.text}
                <div class="iris-md">
                  {@html renderMarkdown(parts.text)}
                </div>
              {/if}

              {#if parts.images.length > 0}
                <div class="mt-2 flex flex-wrap gap-2">
                  {#each parts.images as imgUrl}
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
          {/if}
        {/each}

        <!-- Optimistic Pending Send (visible immediately while POST /v1/runs is in flight) -->
        {#if !activeRun && pendingSend && pendingSend.sessionKey === `${session.agentId}:${session.id}`}
          <div class="iris-card-user {bubbleClass('user')} px-4 py-3 text-[13px] iris-ink">
            <div class="mb-1 text-right text-[10px] font-semibold uppercase tracking-wider iris-accent-ink">
              You
            </div>
            {#if pendingSend.attachments.length > 0}
              <div class="mb-2 flex flex-wrap justify-end gap-2">
                {#each pendingSend.attachments as att (att.id)}
                  {#if att.kind === 'image'}
                    <img
                      src={att.data}
                      alt={att.name}
                      class="max-h-36 rounded-lg object-contain"
                      style="border: 1px solid var(--glass-hairline-strong);"
                    />
                  {:else}
                    <span class="iris-pill px-2 py-0.5 font-mono text-[10.5px]">
                      📄 {att.name}
                    </span>
                  {/if}
                {/each}
              </div>
            {/if}
            {#if pendingSend.text}
              <div class="whitespace-pre-wrap break-words leading-relaxed">{pendingSend.text}</div>
            {/if}
          </div>
          <div class="iris-card-streaming {bubbleClass('assistant', 'wide')} px-4 py-3 text-[13px] iris-text">
            <div class="flex items-center gap-2 text-xs iris-muted">
              <span class="iris-dot-accent h-1.5 w-1.5 animate-pulse rounded-full"></span>
              <span>Sending to gateway… (if another turn is finishing on this host, admission may take a moment)</span>
            </div>
          </div>
        {/if}

        <!-- Live Durable Run Overlay (survives session switches!) -->
        {#if activeRun}
          <!-- Optimistic User Turn -->
          <div class="iris-card-user {bubbleClass('user')} px-4 py-3 text-[13px] iris-ink">
            <div class="mb-1 text-right text-[10px] font-semibold uppercase tracking-wider iris-accent-ink">
              You
            </div>
            {#if activeRun.attachments.length > 0}
              <div class="mb-2 flex flex-wrap justify-end gap-2">
                {#each activeRun.attachments as att (att.id)}
                  {#if att.kind === 'image'}
                    <img
                      src={att.data}
                      alt={att.name}
                      class="max-h-36 rounded-lg object-contain"
                      style="border: 1px solid var(--glass-hairline-strong);"
                    />
                  {:else}
                    <span class="iris-pill px-2 py-0.5 font-mono text-[10.5px]">
                      📄 {att.name}
                    </span>
                  {/if}
                {/each}
              </div>
            {/if}
            {#if activeRun.userText}
              <div class="whitespace-pre-wrap break-words leading-relaxed">{activeRun.userText}</div>
            {/if}
          </div>

          <!-- Sent mid-turn steers -->
          {#each activeRun.steers as steerText}
            <div class="iris-tint-info {bubbleClass('user')} rounded-lg px-3 py-1.5 text-xs">
              <span class="mr-1.5 text-[10px] font-semibold uppercase tracking-wider">
                Steer
              </span>
              {steerText}
            </div>
          {/each}

          <!-- Live Streaming Assistant Card -->
          <div class="iris-card-streaming {bubbleClass('assistant', 'wide')} px-4 py-3 text-[13px] iris-text">
            <div class="mb-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider">
              <span class="flex items-center gap-1.5 iris-accent-ink">
                {#if !isRunTerminal(activeRun.status)}
                  <span class="iris-dot-accent h-1.5 w-1.5 animate-pulse rounded-full"></span>
                {/if}
                {session.agentName} · {activeRun.status.replaceAll('_', ' ')}
              </span>

              {#if isRunTerminal(activeRun.status)}
                <button
                  type="button"
                  class="iris-wash-hover rounded px-1.5 py-0.5 text-[10px] font-normal iris-dim"
                  onclick={onDismissRun}
                >
                  Dismiss
                </button>
              {/if}
            </div>

            <!-- Streaming Reasoning -->
            {#if activeRun.reasoning}
              <details class="iris-card-subtle mb-2.5 px-3 py-1.5 text-xs">
                <summary class="cursor-pointer select-none text-[11px] iris-muted">
                  Thinking…
                </summary>
                <div class="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] iris-dim">
                  {activeRun.reasoning}
                </div>
              </details>
            {/if}

            <!-- Live Tool Call Timeline -->
            {#if activeRun.toolCalls.length > 0}
              <div class="mb-2.5 space-y-1">
                {#each activeRun.toolCalls as tc (tc.id)}
                  <details class="iris-card-subtle px-2.5 py-1.5 text-xs">
                    <summary class="flex cursor-pointer list-none items-center justify-between gap-2 font-mono text-[11px]">
                      <span class="flex min-w-0 items-center gap-1.5">
                        {#if tc.status === 'running'}
                          <span class="iris-dot-accent h-1.5 w-1.5 shrink-0 animate-pulse rounded-full"></span>
                        {:else if tc.status === 'error'}
                          <span class="shrink-0" style="color: var(--err-ink);">✕</span>
                        {:else}
                          <span class="shrink-0" style="color: var(--ok-ink);">✓</span>
                        {/if}
                        <span class="shrink-0 iris-ink">{tc.tool}</span>
                        {#if tc.preview}
                          <span class="truncate iris-dim">{tc.preview}</span>
                        {/if}
                      </span>
                      {#if tc.duration !== undefined}
                        <span class="shrink-0 text-[10px] iris-dim">{tc.duration.toFixed(1)}s</span>
                      {/if}
                    </summary>
                    {#if tc.resultPreview}
                      <pre class="mt-1.5 max-h-44 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] iris-dim">{tc.resultPreview}</pre>
                    {/if}
                  </details>
                {/each}
              </div>
            {/if}

            <!-- Interim commentary -->
            {#each activeRun.interim as note}
              <div
                class="mb-2 pl-2.5 text-xs italic iris-muted"
                style="border-left: 2px solid var(--glass-selected-edge);"
              >
                {note}
              </div>
            {/each}

            <!-- Streaming Markdown Output -->
            {#if activeRun.content}
              <div class="iris-md">
                {@html renderMarkdown(activeRun.content)}
              </div>
            {:else if !isRunTerminal(activeRun.status) && activeRun.toolCalls.length === 0 && !activeRun.pendingApproval}
              <div class="flex items-center gap-2 text-xs iris-muted">
                <span class="iris-dot-accent h-1.5 w-1.5 animate-bounce rounded-full"></span>
                <span>Waiting for response…</span>
              </div>
            {/if}

            <!-- Error / Cancelled Banner -->
            {#if activeRun.error}
              <div class="iris-tint-err mt-2.5 rounded-lg px-3 py-2 text-xs">
                {activeRun.error}
              </div>
            {/if}

            {#if activeRun.pendingSteer}
              <div class="iris-tint-warn mt-2 flex items-center justify-between gap-2 rounded-lg px-3 py-1.5 text-xs">
                <span class="truncate">Undelivered steer: "{activeRun.pendingSteer}"</span>
                <button
                  type="button"
                  class="iris-btn-warn shrink-0 px-2 py-0.5 text-[11px]"
                  onclick={() => {
                    onDraftChange(activeRun.pendingSteer ?? '');
                    textareaEl?.focus();
                  }}
                >
                  Restore to composer
                </button>
              </div>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if !pinnedToBottom}
      <button
        type="button"
        class="iris-pill sticky bottom-3 left-1/2 -translate-x-1/2 px-3 py-1 text-[11px]"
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
        <div class="iris-card-subtle mb-2 flex items-center justify-between gap-2 px-3 py-1.5 text-[11px] iris-muted">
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
              <span class="max-w-[140px] truncate text-[11px] iris-text">{att.name}</span>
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
          <div class="flex items-center gap-1.5">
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
              class="iris-control px-2 py-1 text-[11px] disabled:opacity-45"
              onclick={() => fileInputEl?.click()}
              disabled={isRunning}
              title="Attach image or text file"
            >
              + Attach
            </button>
            <!-- Per-session model picker; the popover opens upward from its trigger -->
            <ModelPicker
              bind:open={modelPickerOpen}
              title="Session Model & Provider"
              activeLabel="active"
              showReasoning
              prefer="above"
              currentModel={activeRun?.servedModel ?? session.model}
              currentProvider={activeRun?.servedProvider ?? session.provider}
              options={modelOptions}
              favorites={favoriteModels}
              loading={loadingModelOptions}
              saving={savingModel}
              error={modelError}
              triggerLabel={formatModelBadge(activeRun?.servedModel ?? session.model) ?? 'Default model'}
              triggerClass="iris-control inline-flex max-w-[220px] items-center gap-1 px-2 py-1 font-mono text-[11px]"
              triggerOpenClass="iris-control-active inline-flex max-w-[220px] items-center gap-1 px-2 py-1 font-mono text-[11px]"
              triggerAriaLabel="Session model: {activeRun?.servedModel ?? session.model ?? 'default'}. Change model"
              triggerTitle="Change model or reasoning effort for this session (/model)"
              focusOnClose={() => textareaEl}
              onClose={() => (modelError = null)}
              onRefresh={onRefreshModels}
              onToggleFavorite={(fav) => void handleToggleFavorite(fav)}
              onSelect={handleModelSelection}
            />
            <span class="hidden text-[10px] iris-dim md:inline">
              /skills · /model · /fork · /stop
            </span>
          </div>

          <div class="flex items-center gap-1.5">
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
                class="iris-btn-primary px-3.5 py-1 text-xs disabled:opacity-40"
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

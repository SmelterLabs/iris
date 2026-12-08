<script lang="ts">
  import { tick } from 'svelte';
  import { getSessionMessages } from '../ipc';
  import { renderMarkdown } from '../markdown';
  import { isRunTerminal } from '../runs';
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
  import ModelPickerPopover from './ModelPickerPopover.svelte';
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
  let modelTriggerEl = $state<HTMLButtonElement | null>(null);

  let sending = $state(false);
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

  // Load persisted messages whenever session or historyVersion changes
  $effect(() => {
    const aid = session.agentId;
    const sid = session.id;
    const _ver = historyVersion;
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

  const displayUsage = $derived(activeRun?.usage ?? lastUsage);

  function formatTokens(n?: number): string {
    if (!n || n <= 0) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
    return String(n);
  }

  const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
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
          composerError = `Image "${file.name}" exceeds 10 MB limit.`;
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

    sending = true;
    const currentAttachments = [...attachments];
    try {
      onDraftChange('');
      onAttachmentsChange([]);
      pinnedToBottom = true;
      await onSend(trimmed, currentAttachments);
    } catch (err) {
      // Restore draft so user never loses their prompt on a failed start
      onDraftChange(trimmed);
      onAttachmentsChange(currentAttachments);
      composerError = err instanceof Error ? err.message : String(err);
    } finally {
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

  async function handleModelSelection(selection: {
    provider: string;
    model: string;
    reasoningEffort?: string;
  }) {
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

  function closeModelPicker(restoreFocus: boolean) {
    modelPickerOpen = false;
    modelError = null;
    if (restoreFocus) textareaEl?.focus();
  }

  function handleComposerKeydown(e: KeyboardEvent) {
    if (showSlashPalette && slashItems.length > 0) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        slashIndex = (slashIndex + 1) % slashItems.length;
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        slashIndex = (slashIndex - 1 + slashItems.length) % slashItems.length;
        return;
      }
      if (e.key === 'Tab') {
        e.preventDefault();
        applySlashItem(slashItems[slashIndex]);
        return;
      }
      if (e.key === 'Enter' && !e.shiftKey) {
        // If user typed an exact built-in command like `/model`, let submit run it; otherwise pick highlighted item
        if (!parseBuiltinCommand(draft)) {
          e.preventDefault();
          applySlashItem(slashItems[slashIndex]);
          return;
        }
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        onDraftChange('');
        return;
      }
    }

    if (e.key === 'Enter' && !e.shiftKey) {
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
    <div class="pointer-events-none absolute inset-3 z-40 flex items-center justify-center rounded-xl border-2 border-dashed border-indigo-400 bg-indigo-950/75 text-sm font-medium text-indigo-100 backdrop-blur-xs">
      Drop images or text/code files to attach
    </div>
  {/if}

  <!-- Session Top Header Bar -->
  <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/95 px-4 py-2">
    <div class="min-w-0 flex-1">
      <div class="flex items-center gap-2">
        <h1 class="truncate text-sm font-semibold text-zinc-100">{session.title}</h1>
        {#if session.pinned}
          <span class="text-xs text-amber-400" title="Pinned">★</span>
        {/if}
        {#if isRunning}
          <span class="inline-flex items-center gap-1 rounded-full bg-indigo-500/20 px-2 py-0.5 text-[10px] font-medium text-indigo-300">
            <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-400"></span>
            {activeRun?.status === 'waiting_for_approval' ? 'Needs Approval' : 'Streaming'}
          </span>
        {/if}
      </div>
      <div class="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-zinc-400">
        <span
          class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-medium"
          style="background-color: {session.agentColor}22; color: {session.agentColor};"
        >
          {session.agentName}
        </span>
        <span class="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-400">{hostName}</span>
        <span
          class="inline-flex items-center gap-1 rounded px-1.5 py-0.5 {projectBadge.inferred
            ? 'border border-dashed border-zinc-700 bg-zinc-900/70 text-zinc-400'
            : 'bg-zinc-900 text-zinc-300'}"
          title={projectBadge.tooltip}
        >
          <span>{projectBadge.name}</span>
          {#if projectBadge.inferred}
            <span class="text-[9.5px] italic text-zinc-500">inferred</span>
          {/if}
        </span>
        {#if session.gitBranch}
          <span class="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-400">
            {session.gitBranch}
          </span>
        {/if}
      </div>
    </div>

    <div class="flex items-center gap-2 text-[11px] text-zinc-500">
      {#if displayUsage && (displayUsage.total_tokens || displayUsage.input_tokens)}
        <div
          class="rounded border border-zinc-800/80 bg-zinc-900/60 px-2 py-1 font-mono text-[10px] text-zinc-400"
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
        class="rounded border border-zinc-800 bg-zinc-900 px-2 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
        onclick={() => void onForkSession()}
        title="Fork session (/fork)"
      >
        Fork
      </button>
      <div class="text-right font-mono text-[10px] text-zinc-500">
        <div>{session.messageCount} msgs</div>
        <div>{formatRelativeTime(session.updatedAt)}</div>
      </div>
    </div>
  </div>

  <!-- Transcript Scroll Container -->
  <!-- svelte-ignore a11y_click_events_have_key_events -->
  <div
    bind:this={transcriptEl}
    class="relative flex-1 overflow-y-auto px-5 py-4"
    onscroll={handleTranscriptScroll}
    onclick={handleTranscriptClick}
  >
    {#if loadingHistory && messages.length === 0}
      <div class="mx-auto max-w-3xl space-y-3">
        {#each [1, 2, 3] as _}
          <div class="h-16 animate-pulse rounded-xl bg-zinc-900/70"></div>
        {/each}
      </div>
    {:else if historyError}
      <div class="mx-auto max-w-3xl rounded-lg border border-red-500/40 bg-red-950/40 p-3 text-xs text-red-200">
        Failed to load messages: {historyError}
      </div>
    {:else if messages.length === 0 && !activeRun}
      <div class="mx-auto mt-12 max-w-md rounded-xl border border-zinc-800/80 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
        <p class="font-medium text-zinc-200">Fresh session with {session.agentName}</p>
        <p class="mt-1.5 leading-relaxed text-zinc-500">
          Send a message below, type <code class="text-zinc-300">/</code> for this agent's skills and commands, or paste/drop screenshots directly into the composer.
        </p>
      </div>
    {:else}
      <div class="mx-auto max-w-3xl space-y-3.5">
        {#each messages as msg, idx (msg.id ?? idx)}
          {@const role = msg.role ?? 'unknown'}
          {@const parts = extractMessageParts(msg.content)}
          {@const reasoning = msg.reasoning || msg.reasoning_content}

          {#if role === 'tool'}
            <details class="rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-3 py-1.5 text-xs text-zinc-400">
              <summary class="cursor-pointer select-none font-mono text-[11px] text-zinc-400 hover:text-zinc-200">
                Tool result · <span class="text-zinc-300">{msg.tool_name ?? 'tool'}</span>
              </summary>
              <pre class="mt-2 max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-300">{parts.text}</pre>
            </details>
          {:else if role === 'user'}
            <div class="ml-10 rounded-xl border border-indigo-500/30 bg-indigo-950/25 px-4 py-3 text-[13px] text-zinc-100">
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-indigo-300/70">
                You
              </div>
              {#if parts.images.length > 0}
                <div class="mb-2 flex flex-wrap gap-2">
                  {#each parts.images as imgUrl}
                    <img
                      src={imgUrl}
                      alt="User attachment"
                      class="max-h-48 rounded-lg border border-zinc-700/80 object-contain"
                    />
                  {/each}
                </div>
              {/if}
              {#if parts.text}
                <div class="whitespace-pre-wrap break-words leading-relaxed">{parts.text}</div>
              {/if}
            </div>
          {:else}
            <div class="mr-6 rounded-xl border border-zinc-800/80 bg-zinc-900/55 px-4 py-3 text-[13px] text-zinc-200">
              <div class="mb-1.5 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                <span>{role === 'assistant' ? session.agentName : role}</span>
                {#if msg.token_count}
                  <span class="font-mono font-normal text-zinc-600">{msg.token_count} tok</span>
                {/if}
              </div>

              {#if reasoning}
                <details class="mb-2.5 rounded-lg border border-zinc-800/70 bg-zinc-950/60 px-3 py-1.5 text-xs">
                  <summary class="cursor-pointer select-none text-[11px] text-zinc-400 hover:text-zinc-200">
                    Thinking / Reasoning
                  </summary>
                  <div class="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] leading-relaxed text-zinc-400">
                    {reasoning}
                  </div>
                </details>
              {/if}

              {#if msg.tool_calls && msg.tool_calls.length > 0}
                <div class="mb-2.5 space-y-1">
                  {#each msg.tool_calls as tc, tcIdx (tc.id ?? tcIdx)}
                    {@const tcName = tc.function?.name ?? tc.name ?? 'tool_call'}
                    {@const tcArgs = tc.function?.arguments ?? (tc.arguments ? JSON.stringify(tc.arguments) : '')}
                    <details class="rounded-md border border-zinc-800/80 bg-zinc-950/70 px-2.5 py-1 text-[11px]">
                      <summary class="cursor-pointer select-none font-mono text-zinc-300">
                        ⚡ {tcName}
                      </summary>
                      {#if tcArgs}
                        <pre class="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap break-all font-mono text-[10.5px] text-zinc-400">{tcArgs}</pre>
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
                      class="max-h-72 rounded-lg border border-zinc-800 object-contain"
                    />
                  {/each}
                </div>
              {/if}
            </div>
          {/if}
        {/each}

        <!-- Live Durable Run Overlay (survives session switches!) -->
        {#if activeRun}
          <!-- Optimistic User Turn -->
          <div class="ml-10 rounded-xl border border-indigo-500/35 bg-indigo-950/30 px-4 py-3 text-[13px] text-zinc-100">
            <div class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-indigo-300/70">
              You
            </div>
            {#if activeRun.attachments.length > 0}
              <div class="mb-2 flex flex-wrap gap-2">
                {#each activeRun.attachments as att (att.id)}
                  {#if att.kind === 'image'}
                    <img
                      src={att.data}
                      alt={att.name}
                      class="max-h-36 rounded-lg border border-zinc-700 object-contain"
                    />
                  {:else}
                    <span class="rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 font-mono text-[10.5px] text-zinc-300">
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
            <div class="ml-16 rounded-lg border border-sky-500/35 bg-sky-950/25 px-3 py-1.5 text-xs text-sky-200">
              <span class="mr-1.5 text-[10px] font-semibold uppercase tracking-wider text-sky-400">
                Steer
              </span>
              {steerText}
            </div>
          {/each}

          <!-- Live Streaming Assistant Card -->
          <div class="mr-6 rounded-xl border border-indigo-500/35 bg-zinc-900/75 px-4 py-3 text-[13px] text-zinc-100">
            <div class="mb-2 flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider">
              <span class="flex items-center gap-1.5 text-indigo-300">
                {#if !isRunTerminal(activeRun.status)}
                  <span class="h-1.5 w-1.5 animate-pulse rounded-full bg-indigo-400"></span>
                {/if}
                {session.agentName} · {activeRun.status.replaceAll('_', ' ')}
              </span>

              {#if isRunTerminal(activeRun.status)}
                <button
                  type="button"
                  class="rounded px-1.5 py-0.5 text-[10px] font-normal text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
                  onclick={onDismissRun}
                >
                  Dismiss
                </button>
              {/if}
            </div>

            <!-- Streaming Reasoning -->
            {#if activeRun.reasoning}
              <details class="mb-2.5 rounded-lg border border-zinc-800/80 bg-zinc-950/70 px-3 py-1.5 text-xs">
                <summary class="cursor-pointer select-none text-[11px] text-zinc-400 hover:text-zinc-200">
                  Thinking…
                </summary>
                <div class="mt-2 whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-400">
                  {activeRun.reasoning}
                </div>
              </details>
            {/if}

            <!-- Live Tool Call Timeline -->
            {#if activeRun.toolCalls.length > 0}
              <div class="mb-2.5 space-y-1">
                {#each activeRun.toolCalls as tc (tc.id)}
                  <details class="rounded-lg border border-zinc-800/80 bg-zinc-950/75 px-2.5 py-1.5 text-xs">
                    <summary class="flex cursor-pointer list-none items-center justify-between gap-2 font-mono text-[11px]">
                      <span class="flex min-w-0 items-center gap-1.5">
                        {#if tc.status === 'running'}
                          <span class="h-1.5 w-1.5 shrink-0 animate-pulse rounded-full bg-indigo-400"></span>
                        {:else if tc.status === 'error'}
                          <span class="shrink-0 text-red-400">✕</span>
                        {:else}
                          <span class="shrink-0 text-emerald-400">✓</span>
                        {/if}
                        <span class="shrink-0 text-zinc-200">{tc.tool}</span>
                        {#if tc.preview}
                          <span class="truncate text-zinc-500">{tc.preview}</span>
                        {/if}
                      </span>
                      {#if tc.duration !== undefined}
                        <span class="shrink-0 text-[10px] text-zinc-500">{tc.duration.toFixed(1)}s</span>
                      {/if}
                    </summary>
                    {#if tc.resultPreview}
                      <pre class="mt-1.5 max-h-44 overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px] text-zinc-400">{tc.resultPreview}</pre>
                    {/if}
                  </details>
                {/each}
              </div>
            {/if}

            <!-- Interim commentary -->
            {#each activeRun.interim as note}
              <div class="mb-2 border-l-2 border-zinc-700 pl-2.5 text-xs italic text-zinc-400">
                {note}
              </div>
            {/each}

            <!-- Streaming Markdown Output -->
            {#if activeRun.content}
              <div class="iris-md">
                {@html renderMarkdown(activeRun.content)}
              </div>
            {:else if !isRunTerminal(activeRun.status) && activeRun.toolCalls.length === 0 && !activeRun.pendingApproval}
              <div class="flex items-center gap-2 text-xs text-zinc-400">
                <span class="h-1.5 w-1.5 animate-bounce rounded-full bg-indigo-400"></span>
                <span>Waiting for response…</span>
              </div>
            {/if}

            <!-- Error / Cancelled Banner -->
            {#if activeRun.error}
              <div class="mt-2.5 rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-2 text-xs text-red-200">
                {activeRun.error}
              </div>
            {/if}

            {#if activeRun.pendingSteer}
              <div class="mt-2 flex items-center justify-between gap-2 rounded-lg border border-amber-500/30 bg-amber-950/30 px-3 py-1.5 text-xs text-amber-200">
                <span class="truncate">Undelivered steer: "{activeRun.pendingSteer}"</span>
                <button
                  type="button"
                  class="shrink-0 rounded bg-amber-500/20 px-2 py-0.5 text-[11px] hover:bg-amber-500/30"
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
        class="sticky bottom-3 left-1/2 -translate-x-1/2 rounded-full border border-zinc-700 bg-zinc-900/95 px-3 py-1 text-[11px] text-zinc-200 shadow-lg hover:bg-zinc-800"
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
  <div class="shrink-0 border-t border-zinc-800/80 bg-zinc-950 px-4 py-3">
    <div class="relative mx-auto max-w-3xl">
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
        <div class="mb-2 flex items-center justify-between gap-2 rounded-lg border border-zinc-800 bg-zinc-900/70 px-3 py-1.5 text-[11px] text-zinc-400">
          <span>
            Originated in <code class="text-zinc-200">{session.source}</code> (read-only over :8642) — sending a message will automatically fork it into an Iris session with full history.
          </span>
        </div>
      {/if}

      {#if composerError}
        <div class="mb-2 flex items-center justify-between rounded-lg border border-red-500/40 bg-red-950/40 px-3 py-1.5 text-xs text-red-200">
          <span>{composerError}</span>
          <button
            type="button"
            class="text-red-300 hover:text-red-100"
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
            <div class="relative flex items-center gap-1.5 rounded-lg border border-zinc-800 bg-zinc-900 px-2 py-1 text-xs">
              {#if att.kind === 'image'}
                <img src={att.data} alt={att.name} class="h-8 w-8 rounded object-cover" />
              {:else}
                <span class="text-zinc-400">📄</span>
              {/if}
              <span class="max-w-[140px] truncate text-[11px] text-zinc-300">{att.name}</span>
              <button
                type="button"
                class="rounded px-1 text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
                onclick={() => removeAttachment(att.id)}
                title="Remove attachment"
              >
                ×
              </button>
            </div>
          {/each}
        </div>
      {/if}

      <div class="rounded-xl border border-zinc-800 bg-zinc-900/75 p-2 focus-within:border-indigo-500/70">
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
          class="max-h-48 w-full resize-y bg-transparent px-2 py-1 text-xs leading-relaxed text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
        ></textarea>

        <div class="mt-1 flex items-center justify-between gap-2 border-t border-zinc-800/60 pt-1.5">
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
              class="rounded-md border border-zinc-800 bg-zinc-950/70 px-2 py-1 text-[11px] text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
              onclick={() => fileInputEl?.click()}
              disabled={isRunning}
              title="Attach image or text file"
            >
              + Attach
            </button>

            <!-- Per-session model picker trigger; the popover opens upward from here -->
            <button
              bind:this={modelTriggerEl}
              type="button"
              class="inline-flex max-w-[220px] items-center gap-1 rounded-md border px-2 py-1 font-mono text-[11px] transition {modelPickerOpen
                ? 'border-indigo-500/70 bg-zinc-900 text-white'
                : 'border-zinc-800 bg-zinc-950/70 text-zinc-300 hover:border-indigo-500/60 hover:text-white'}"
              onclick={() => (modelPickerOpen ? closeModelPicker(false) : (modelPickerOpen = true))}
              aria-haspopup="dialog"
              aria-expanded={modelPickerOpen}
              aria-label="Session model: {activeRun?.servedModel ?? session.model ?? 'default'}. Change model"
              title="Change model or reasoning effort for this session (/model)"
            >
              <span class="truncate">{formatModelBadge(activeRun?.servedModel ?? session.model) ?? 'Default model'}</span>
              <span class="shrink-0 text-[9px] text-zinc-500">{modelPickerOpen ? '▾' : '▴'}</span>
            </button>
            <span class="hidden text-[10px] text-zinc-500 md:inline">
              /skills · /model · /fork · /stop
            </span>
          </div>

          <div class="flex items-center gap-1.5">
            {#if isRunning}
              <button
                type="button"
                disabled={steering || !draft.trim()}
                class="rounded-md border border-sky-500/50 bg-sky-950/60 px-3 py-1 text-xs font-medium text-sky-200 hover:bg-sky-900/70 disabled:opacity-40"
                onclick={() => void handleSubmit()}
                title="Inject steering guidance mid-turn"
              >
                {steering ? 'Steering…' : 'Steer'}
              </button>
              <button
                type="button"
                disabled={stopping}
                class="rounded-md bg-red-600 px-3 py-1 text-xs font-medium text-white hover:bg-red-500 disabled:opacity-50"
                onclick={() => void handleStop()}
                title="Stop active run (/stop)"
              >
                {stopping ? 'Stopping…' : 'Stop'}
              </button>
            {:else}
              <button
                type="button"
                disabled={sending || (!draft.trim() && attachments.length === 0)}
                class="rounded-md bg-indigo-600 px-3.5 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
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

<ModelPickerPopover
  open={modelPickerOpen}
  anchor={modelTriggerEl}
  currentModel={activeRun?.servedModel ?? session.model}
  currentProvider={activeRun?.servedProvider ?? session.provider}
  options={modelOptions}
  favorites={favoriteModels}
  loading={loadingModelOptions}
  saving={savingModel}
  error={modelError}
  onClose={closeModelPicker}
  onRefresh={onRefreshModels}
  onToggleFavorite={(fav) => void handleToggleFavorite(fav)}
  onSelect={handleModelSelection}
/>

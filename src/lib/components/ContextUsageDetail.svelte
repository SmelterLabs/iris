<script lang="ts">
  import { describeContextUsage } from '../contextUsage';
  import {
    buildSessionExportJson,
    rawMessagePreview,
    summarizeMessageRoles,
  } from '../environmentTab';
  import { getSessionMessages } from '../ipc';
  import { saveTextAsFile } from '../saveFile';
  import {
    DASH,
    formatCompactTokens,
    formatDateTime,
    formatExactTokens,
    type SessionMetricsView,
  } from '../statusBar';
  import type { PersistedMessage, RunUsage, SessionSummary } from '../types';
  import ModelLabel from './ModelLabel.svelte';

  interface Props {
    session: SessionSummary;
    metrics: SessionMetricsView | null;
    lastUsage: RunUsage | null;
    onBack: () => void;
    /** Optional loader override for tests. */
    loadMessages?: (agentId: string, sessionId: string) => Promise<PersistedMessage[]>;
  }

  let {
    session,
    metrics,
    lastUsage,
    onBack,
    loadMessages = defaultLoadMessages,
  }: Props = $props();

  async function defaultLoadMessages(agentId: string, sessionId: string): Promise<PersistedMessage[]> {
    const raw = (await getSessionMessages(agentId, sessionId, 200)) as {
      data?: PersistedMessage[];
      messages?: PersistedMessage[];
    };
    return Array.isArray(raw?.data) ? raw.data : Array.isArray(raw?.messages) ? raw.messages : [];
  }

  let rawExpanded = $state(false);
  let loadingMessages = $state(false);
  let loadError = $state<string | null>(null);
  let loadedSessionKey = $state<string | null>(null);
  let messages = $state<PersistedMessage[]>([]);
  let exportStatus = $state<string | null>(null);

  const sessionKey = $derived(`${session.agentId}:${session.id}`);
  const contextView = $derived(
    describeContextUsage({ metrics, lastUsage, sessionModel: session.model }),
  );
  const roleCounts = $derived(
    loadedSessionKey === sessionKey ? summarizeMessageRoles(messages) : null,
  );

  // Reset lazy raw messages when switching sessions.
  $effect(() => {
    if (loadedSessionKey && loadedSessionKey !== sessionKey) {
      rawExpanded = false;
      messages = [];
      loadedSessionKey = null;
      loadError = null;
    }
  });

  async function ensureMessagesLoaded(): Promise<PersistedMessage[]> {
    if (loadedSessionKey === sessionKey) return messages;
    loadingMessages = true;
    loadError = null;
    try {
      const result = await loadMessages(session.agentId, session.id);
      messages = result;
      loadedSessionKey = sessionKey;
      return result;
    } catch (err) {
      loadError = err instanceof Error ? err.message : 'Could not load session messages.';
      return [];
    } finally {
      loadingMessages = false;
    }
  }

  async function toggleRawMessages() {
    if (rawExpanded) {
      rawExpanded = false;
      return;
    }
    rawExpanded = true;
    await ensureMessagesLoaded();
  }

  async function handleExport() {
    exportStatus = null;
    const list = await ensureMessagesLoaded();
    const json = buildSessionExportJson({
      session,
      metrics,
      lastUsage,
      messages: list,
    });
    const safeId = session.id.replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 48) || 'session';
    try {
      const outcome = await saveTextAsFile(`${safeId}-session.json`, json);
      exportStatus = outcome === 'cancelled' ? null : 'Exported';
    } catch {
      exportStatus = 'Export failed';
    }
  }

  const fmtTok = (value: number | null | undefined): string =>
    typeof value === 'number' && Number.isFinite(value) ? formatExactTokens(value) : DASH;

  const fmtCompact = (value: number | null | undefined): string =>
    typeof value === 'number' && Number.isFinite(value) ? formatCompactTokens(value) : DASH;

  const tokens = $derived(metrics?.bridgeAvailable && metrics.source !== 'none' ? metrics.tokens : null);
  const totalTokens = $derived(
    tokens?.total ??
      lastUsage?.total_tokens ??
      (tokens?.prompt !== null && tokens?.prompt !== undefined
        ? tokens.prompt + (tokens.output ?? 0)
        : lastUsage && (lastUsage.input_tokens || lastUsage.output_tokens)
          ? (lastUsage.input_tokens ?? 0) + (lastUsage.output_tokens ?? 0)
          : null),
  );
  const inputTokens = $derived(tokens?.input ?? lastUsage?.input_tokens ?? null);
  const outputTokens = $derived(tokens?.output ?? lastUsage?.output_tokens ?? null);
  const reasoningTokens = $derived(tokens?.reasoning ?? null);
  const cacheReadTokens = $derived(tokens?.cacheRead ?? lastUsage?.cache_read_tokens ?? null);
  const cacheWriteTokens = $derived(tokens?.cacheWrite ?? lastUsage?.cache_write_tokens ?? null);

  const createdLabel = $derived(
    formatDateTime(session.createdAt > 1e12 ? session.createdAt : session.createdAt * 1000) || DASH,
  );
  const updatedLabel = $derived(
    formatDateTime(session.updatedAt > 1e12 ? session.updatedAt : session.updatedAt * 1000) || DASH,
  );
</script>

<div class="flex min-h-0 flex-1 flex-col" data-context-usage-detail>
  <div class="iris-hairline-b flex shrink-0 items-center justify-between gap-2 px-3 py-2">
    <div class="flex min-w-0 items-center gap-1.5">
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring inline-flex items-center gap-1 rounded-md px-1.5 py-1 text-[11px] iris-muted"
        data-context-usage-back
        onclick={onBack}
      >
        <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M10 3.5 5.5 8 10 12.5" />
        </svg>
        <span>Environment</span>
      </button>
      <span class="text-xs font-medium iris-ink">Context &amp; Usage</span>
    </div>

    <div class="flex shrink-0 items-center gap-1.5">
      {#if exportStatus}
        <span class="text-[10.5px] iris-ok-ink" role="status">{exportStatus}</span>
      {/if}
      <button
        type="button"
        class="iris-pill iris-focus-ring inline-flex items-center gap-1 px-2 py-0.5 text-[11px] iris-text"
        data-export-session
        onclick={() => void handleExport()}
      >
        <svg width="11" height="11" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M8 2.5v7.5M5 7l3 3 3-3M3 12.5h10" />
        </svg>
        <span>Export session</span>
      </button>
    </div>
  </div>

  <div class="flex-1 space-y-3 overflow-y-auto p-3 text-xs">
    <!-- Context headline -->
    <div class="iris-card space-y-1 p-3">
      <div class="flex items-center justify-between gap-2">
        <span class="text-[10.5px] font-medium uppercase tracking-wider iris-dim">Context Window</span>
        <span class="font-mono text-[11px] iris-ink">{contextView.summary}</span>
      </div>
      <p class="text-[11px] iris-muted">{contextView.headline}</p>
    </div>

    <!-- Stats grid -->
    <div class="grid grid-cols-2 gap-2" data-usage-stats-grid>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Session</div>
        <div class="mt-0.5 truncate font-medium iris-ink" title={session.title}>{session.title || 'Untitled'}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Messages</div>
        <div class="mt-0.5 font-mono iris-ink">
          {roleCounts ? `${roleCounts.total} (${roleCounts.user}u / ${roleCounts.assistant}a)` : session.messageCount}
        </div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Provider</div>
        <div class="mt-0.5 truncate iris-ink">{metrics?.provider ?? session.provider ?? DASH}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Model</div>
        <div class="mt-0.5 truncate text-[11px] iris-ink">
          {#if metrics?.model ?? session.model}
            <ModelLabel
              model={(metrics?.model ?? session.model) as string}
              provider={metrics?.provider ?? session.provider}
            />
          {:else}
            {DASH}
          {/if}
        </div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Context Limit</div>
        <div class="mt-0.5 font-mono iris-ink">
          {metrics?.context ? `${fmtCompact(metrics.context.used)} / ${fmtCompact(metrics.context.max)}` : DASH}
        </div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Total Tokens</div>
        <div class="mt-0.5 font-mono iris-ink">{fmtTok(totalTokens)}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Input Tokens</div>
        <div class="mt-0.5 font-mono iris-ink">{fmtTok(inputTokens)}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Output Tokens</div>
        <div class="mt-0.5 font-mono iris-ink">{fmtTok(outputTokens)}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Reasoning Tokens</div>
        <div class="mt-0.5 font-mono iris-ink">{fmtTok(reasoningTokens)}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Cache Read / Write</div>
        <div class="mt-0.5 font-mono iris-ink">{fmtCompact(cacheReadTokens)} / {fmtCompact(cacheWriteTokens)}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Created</div>
        <div class="mt-0.5 text-[11px] iris-muted">{createdLabel}</div>
      </div>
      <div class="iris-card p-2.5">
        <div class="text-[10px] uppercase tracking-wider iris-dim">Last Activity</div>
        <div class="mt-0.5 text-[11px] iris-muted">{updatedLabel}</div>
      </div>
    </div>

    <!-- Raw messages (collapsed by default; zero fetch/render cost until expanded) -->
    <div class="iris-card overflow-hidden">
      <button
        type="button"
        class="iris-wash-hover iris-focus-ring flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
        aria-expanded={rawExpanded}
        data-raw-messages-toggle
        onclick={() => void toggleRawMessages()}
      >
        <span class="font-medium iris-ink">Raw messages</span>
        <span class="inline-flex items-center gap-1.5 text-[11px] iris-dim">
          <span>{loadedSessionKey === sessionKey ? messages.length : session.messageCount}</span>
          <svg
            width="12"
            height="12"
            viewBox="0 0 16 16"
            fill="none"
            stroke="currentColor"
            stroke-width="1.5"
            stroke-linecap="round"
            stroke-linejoin="round"
            class="transition-transform {rawExpanded ? 'rotate-90' : ''}"
            aria-hidden="true"
          >
            <path d="M6 3.5 10.5 8 6 12.5" />
          </svg>
        </span>
      </button>

      {#if rawExpanded}
        <div class="iris-hairline-t max-h-72 space-y-1.5 overflow-y-auto p-2.5" data-raw-messages-list>
          {#if loadingMessages}
            <p class="text-[11px] iris-dim" role="status">Loading messages…</p>
          {:else if loadError}
            <p class="text-[11px] iris-err-ink" role="alert">{loadError}</p>
          {:else if messages.length === 0}
            <p class="text-[11px] iris-dim">No stored messages for this session.</p>
          {:else}
            {#each messages as msg, index (msg.id ?? index)}
              {@const preview = rawMessagePreview(msg.display_content ?? msg.content)}
              <div class="rounded-md p-2" style="background: var(--glass-wash);">
                <div class="flex items-center justify-between gap-2 text-[10px]">
                  <span class="font-mono font-semibold uppercase iris-accent-ink">{msg.role}</span>
                  {#if typeof msg.token_count === 'number' && msg.token_count > 0}
                    <span class="font-mono iris-dim">{formatCompactTokens(msg.token_count)} tok</span>
                  {/if}
                </div>
                <p class="mt-1 line-clamp-3 whitespace-pre-wrap break-words text-[11px] iris-muted">
                  {preview || '(no text content)'}
                </p>
              </div>
            {/each}
          {/if}
        </div>
      {/if}
    </div>
  </div>
</div>

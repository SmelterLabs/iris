<script lang="ts">
  import { getSessionMessages } from '../ipc';
  import { formatModelBadge, formatRelativeTime } from '../sessions';
  import type { SessionSummary } from '../types';

  interface Props {
    session: SessionSummary;
    hostName: string;
  }

  interface MessageItem {
    id?: string | number;
    role?: string;
    content?: unknown;
    tool_name?: string | null;
    timestamp?: number | string | null;
  }

  let { session, hostName }: Props = $props();

  let messages = $state<MessageItem[]>([]);
  let loading = $state(false);
  let error = $state<string | null>(null);

  $effect(() => {
    const aid = session.agentId;
    const sid = session.id;
    let cancelled = false;
    loading = true;
    error = null;
    messages = [];

    getSessionMessages(aid, sid, 80, 0)
      .then((res) => {
        if (cancelled) return;
        const raw = res as { data?: MessageItem[]; messages?: MessageItem[] };
        messages = raw?.data ?? raw?.messages ?? [];
      })
      .catch((err) => {
        if (cancelled) return;
        error = err instanceof Error ? err.message : String(err);
      })
      .finally(() => {
        if (!cancelled) loading = false;
      });

    return () => {
      cancelled = true;
    };
  });

  function renderContent(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === 'string') return part;
          if (part && typeof part === 'object' && 'text' in part) {
            return String((part as { text?: unknown }).text ?? '');
          }
          return JSON.stringify(part);
        })
        .filter(Boolean)
        .join('\n');
    }
    if (content == null) return '';
    return JSON.stringify(content, null, 2);
  }
</script>

<div class="flex min-h-0 flex-1 flex-col">
  <!-- Session Metadata Header -->
  <div class="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-zinc-800/80 bg-zinc-950/90 px-4 py-2.5">
    <div class="min-w-0">
      <div class="flex items-center gap-2">
        <h1 class="truncate text-sm font-semibold text-zinc-100">{session.title}</h1>
        {#if session.pinned}
          <span class="text-xs text-amber-400">★</span>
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
        <span class="rounded bg-zinc-900 px-1.5 py-0.5 text-zinc-300">{session.projectName}</span>
        {#if session.gitBranch}
          <span class="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-zinc-400">
            {session.gitBranch}
          </span>
        {/if}
        {#if formatModelBadge(session.model)}
          <span class="rounded border border-zinc-800 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300">
            {formatModelBadge(session.model)}
          </span>
        {/if}
      </div>
    </div>

    <div class="text-right font-mono text-[11px] text-zinc-500">
      <div>{session.messageCount} msgs</div>
      <div>Updated {formatRelativeTime(session.updatedAt)}</div>
    </div>
  </div>

  <!-- Read-Only Transcript Preview (Full Streaming Chat + Composer lands in M3) -->
  <div class="flex-1 overflow-y-auto px-5 py-4">
    {#if loading}
      <p class="text-xs text-zinc-500">Loading messages…</p>
    {:else if error}
      <div class="rounded-lg border border-red-500/40 bg-red-950/40 p-3 text-xs text-red-200">
        Failed to load messages: {error}
      </div>
    {:else if messages.length === 0}
      <div class="rounded-lg border border-zinc-800/80 bg-zinc-900/40 p-6 text-center text-xs text-zinc-400">
        No messages in this session yet.
      </div>
    {:else}
      <div class="mx-auto max-w-3xl space-y-3">
        {#each messages as msg, idx (msg.id ?? idx)}
          {@const role = msg.role ?? 'unknown'}
          {@const text = renderContent(msg.content)}
          {#if role === 'tool'}
            <details class="rounded-lg border border-zinc-800/70 bg-zinc-900/40 px-3 py-2 text-xs text-zinc-400">
              <summary class="cursor-pointer font-mono text-[11px] text-zinc-400">
                Tool: {msg.tool_name ?? 'tool_result'}
              </summary>
              <pre class="mt-2 max-h-60 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-zinc-300">{text}</pre>
            </details>
          {:else}
            <div
              class="rounded-xl border px-4 py-3 text-xs leading-relaxed {role === 'user'
                ? 'ml-10 border-indigo-500/30 bg-indigo-950/25 text-zinc-100'
                : 'mr-10 border-zinc-800/80 bg-zinc-900/60 text-zinc-200'}"
            >
              <div class="mb-1 text-[10px] font-semibold uppercase tracking-wider text-zinc-500">
                {role}
              </div>
              <div class="whitespace-pre-wrap break-words">{text || '(empty)'}</div>
            </div>
          {/if}
        {/each}
      </div>
    {/if}
  </div>

  <!-- M3 Composer Placeholder Bar -->
  <div class="shrink-0 border-t border-zinc-800/80 bg-zinc-950 px-4 py-2.5 text-center text-[11px] text-zinc-500">
    Streaming chat composer, <code class="text-zinc-300">/</code> skills, inline tool approvals &amp; model switcher land in <strong class="text-zinc-300">M3</strong>.
  </div>
</div>

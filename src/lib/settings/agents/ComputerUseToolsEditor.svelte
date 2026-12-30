<script lang="ts">
  import type { ComputerUseRouteConfig, ToolRouteAvailableScopes } from '../../types';
  import Switch from '../Switch.svelte';
  import { formatCommaToolList, parseCommaToolList } from './hostToolRoutes';

  /**
   * Built-in browser/computer-use toolset toggle, discovered MCP servers, and extra/exit
   * tool names for a per-agent computer-use route. Used both inline in `ComputerUseModelRow`
   * and inside the agent page's Advanced block.
   */
  interface Props {
    subject: string;
    value: ComputerUseRouteConfig;
    availableScopes: ToolRouteAvailableScopes;
    busy: boolean;
    onChange: (patch: Partial<ComputerUseRouteConfig>) => void;
  }

  let { subject, value, availableScopes, busy, onChange }: Props = $props();

  const discoveredMcp = $derived(availableScopes.mcpServers);
  const extraSavedMcp = $derived(
    value.mcpServers.filter((name) => !discoveredMcp.some((entry) => entry.name === name)),
  );

  let extraToolsDraft = $state('');
  let exitToolsDraft = $state('');

  $effect(() => {
    extraToolsDraft = formatCommaToolList(value.extraTools);
  });

  $effect(() => {
    exitToolsDraft = formatCommaToolList(value.exitTools);
  });

  function toggleMcpServer(name: string) {
    const exists = value.mcpServers.includes(name);
    const next = exists
      ? value.mcpServers.filter((item) => item !== name)
      : [...value.mcpServers, name];
    onChange({ mcpServers: next });
  }

  function commitExtraTools() {
    const next = parseCommaToolList(extraToolsDraft);
    const same =
      next.length === value.extraTools.length &&
      next.every((item, idx) => item === value.extraTools[idx]);
    if (!same) onChange({ extraTools: next });
  }

  function commitExitTools() {
    const next = parseCommaToolList(exitToolsDraft);
    const same =
      next.length === value.exitTools.length &&
      next.every((item, idx) => item === value.exitTools[idx]);
    if (!same) onChange({ exitTools: next });
  }
</script>

<div class="space-y-3 text-xs">
  <div class="flex items-center justify-between gap-3 select-none">
    <span class="iris-text">Built-in browser &amp; computer-use toolsets</span>
    <Switch
      label="Built-in browser & computer-use toolsets"
      checked={value.includeBuiltinTools}
      disabled={busy}
      data-computer-use-builtin
      onChange={(includeBuiltinTools) => onChange({ includeBuiltinTools })}
    />
  </div>

  <div data-computer-use-mcp-list>
    <div class="font-medium iris-text">MCP servers discovered on this agent</div>
    {#if discoveredMcp.length === 0 && extraSavedMcp.length === 0}
      <p class="mt-1 iris-dim" data-computer-use-mcp-empty>
        No MCP servers discovered on this agent.
      </p>
    {:else}
      <div class="mt-1.5 flex flex-wrap gap-1.5">
        {#each discoveredMcp as server (server.name)}
          {@const checked = value.mcpServers.includes(server.name)}
          <button
            type="button"
            role="switch"
            aria-checked={checked}
            disabled={busy}
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs transition-colors select-none disabled:opacity-50 {checked
              ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)] iris-ink'
              : 'border-white/10 iris-muted hover:border-white/20'}"
            data-computer-use-mcp={server.name}
            onclick={() => toggleMcpServer(server.name)}
          >
            <span class="font-mono">{server.name}</span>
            {#if !server.enabled}
              <span class="iris-dim">(disabled)</span>
            {/if}
          </button>
        {/each}
        {#each extraSavedMcp as savedName (savedName)}
          <button
            type="button"
            role="switch"
            aria-checked={true}
            disabled={busy}
            class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2.5 py-1 text-xs iris-ink select-none disabled:opacity-50"
            data-computer-use-mcp={savedName}
            onclick={() => toggleMcpServer(savedName)}
          >
            <span class="font-mono">{savedName}</span>
            <span class="iris-dim">(not listed)</span>
          </button>
        {/each}
      </div>
    {/if}
  </div>

  <div class="grid gap-2.5 sm:grid-cols-2">
    <label class="block">
      <span class="font-medium iris-text">Additional tool names</span>
      <input
        type="text"
        class="iris-input mt-1 w-full px-2 py-1 font-mono text-xs"
        placeholder="e.g. desktop_click, capture_screen"
        aria-label="Additional tool names for {subject}"
        data-computer-use-extra-tools
        bind:value={extraToolsDraft}
        disabled={busy}
        onblur={commitExtraTools}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitExtraTools();
          }
        }}
      />
      <span class="mt-0.5 block text-xs iris-dim">
        Comma-separated exact names or globs that trigger this route.
      </span>
    </label>

    <label class="block">
      <span class="font-medium iris-text">Exit / release tool names</span>
      <input
        type="text"
        class="iris-input mt-1 w-full px-2 py-1 font-mono text-xs"
        placeholder="e.g. release_session, close_browser"
        aria-label="Exit or release tool names for {subject}"
        data-computer-use-exit-tools
        bind:value={exitToolsDraft}
        disabled={busy}
        onblur={commitExitTools}
        onkeydown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitExitTools();
          }
        }}
      />
      <span class="mt-0.5 block text-xs iris-dim">
        Comma-separated tools that restore the primary model right away.
      </span>
    </label>
  </div>
</div>

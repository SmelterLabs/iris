<script lang="ts">
  import ModelPicker from '../../components/ModelPicker.svelte';
  import { modelAccessibleName } from '../../modelDisplay';
  import { parseReasoningEffort } from '../../reasoningEffort';
  import type {
    ComputerUseActivation,
    ComputerUseRouteConfig,
    FavoriteModel,
    ModelOptionsResponse,
  } from '../../types';
  import type { ModelSource } from '../../agentModels';
  import {
    computerUseSummary,
    formatCommaToolList,
    parseCommaToolList,
    UNKNOWN_HOST_TOOL_ROUTES,
    type HostToolRoutesView,
  } from './hostToolRoutes';

  const ACTIVATION_OPTIONS: ReadonlyArray<{ value: ComputerUseActivation; label: string }> = [
    { value: 'second_call', label: 'After 2nd computer-use step (Recommended)' },
    { value: 'immediate', label: 'Immediately on 1st step' },
  ];

  interface Props {
    mode: 'global' | 'agent';
    idPrefix: string;
    subject: string;
    hostName?: string;
    sourceNote: string;
    options: ModelOptionsResponse | null;
    loading: boolean;
    loadError: string | null;
    favorites: FavoriteModel[];
    busy: boolean;
    value: ComputerUseRouteConfig;
    source?: ModelSource | null;
    hasOwnOverride?: boolean;
    hostToolRoutes?: HostToolRoutesView;
    checking?: boolean;
    globalSummary?: string;
    retrySummary?: string;
    warning?: { badge: string; message: string } | null;
    onRefresh: (() => void) | null;
    onToggleFavorite: (fav: FavoriteModel) => void;
    onChange: (next: ComputerUseRouteConfig) => Promise<void> | void;
    onClearOverride?: () => Promise<void> | void;
    onAdoptHost?: () => Promise<void> | void;
    onRetry?: () => Promise<void> | void;
  }

  let {
    mode,
    idPrefix,
    subject,
    hostName = '',
    sourceNote,
    options,
    loading,
    loadError,
    favorites,
    busy,
    value,
    source = null,
    hasOwnOverride = false,
    hostToolRoutes = UNKNOWN_HOST_TOOL_ROUTES,
    checking = false,
    globalSummary = '',
    retrySummary = '',
    warning = null,
    onRefresh,
    onToggleFavorite,
    onChange,
    onClearOverride,
    onAdoptHost,
    onRetry,
  }: Props = $props();

  const enabled = $derived(Boolean(value.enabled && value.model));
  const enabledModel = $derived(enabled ? value.model : null);

  const editable = $derived(
    mode === 'global'
      ? true
      : (hostToolRoutes.status === 'ready' && hostToolRoutes.writable && !hostToolRoutes.pushing) ||
          hostToolRoutes.status === 'absent',
  );

  const discoveredMcp = $derived(hostToolRoutes.availableScopes.mcpServers);
  const extraSavedMcp = $derived(
    value.mcpServers.filter((name) => !discoveredMcp.some((entry) => entry.name === name)),
  );

  const scopeSummary = $derived.by(() => {
    const parts: string[] = [];
    if (value.includeBuiltinTools) parts.push('Built-in tools');
    if (value.mcpServers.length > 0) {
      parts.push(
        value.mcpServers.length === 1 ? '1 MCP server' : `${value.mcpServers.length} MCP servers`,
      );
    }
    if (value.extraTools.length > 0) {
      parts.push(
        value.extraTools.length === 1 ? '1 extra tool' : `${value.extraTools.length} extra tools`,
      );
    }
    if (value.exitTools.length > 0) {
      parts.push(
        value.exitTools.length === 1 ? '1 exit tool' : `${value.exitTools.length} exit tools`,
      );
    }
    return parts.length > 0 ? parts.join(' · ') : 'No tools selected';
  });

  const triggerAria = $derived(
    enabledModel
      ? `Computer use model for ${subject}: ${modelAccessibleName(enabledModel.model, { provider: enabledModel.provider })}. Change model`
      : `Computer use model for ${subject}: off, use default model. Change model`,
  );

  let extraToolsDraft = $state('');
  let exitToolsDraft = $state('');

  $effect(() => {
    extraToolsDraft = formatCommaToolList(value.extraTools);
  });

  $effect(() => {
    exitToolsDraft = formatCommaToolList(value.exitTools);
  });

  function update(patch: Partial<ComputerUseRouteConfig>) {
    void onChange({ ...value, ...patch });
  }

  function toggleMcpServer(name: string) {
    const exists = value.mcpServers.includes(name);
    const next = exists
      ? value.mcpServers.filter((item) => item !== name)
      : [...value.mcpServers, name];
    update({ mcpServers: next });
  }

  function commitExtraTools() {
    const next = parseCommaToolList(extraToolsDraft);
    const same =
      next.length === value.extraTools.length &&
      next.every((item, idx) => item === value.extraTools[idx]);
    if (!same) update({ extraTools: next });
  }

  function commitExitTools() {
    const next = parseCommaToolList(exitToolsDraft);
    const same =
      next.length === value.exitTools.length &&
      next.every((item, idx) => item === value.exitTools[idx]);
    if (!same) update({ exitTools: next });
  }

  const agentAttr = $derived(
    mode === 'agent'
      ? source === 'agent'
        ? 'own'
        : source === 'global'
          ? 'inherited'
          : source ?? (hasOwnOverride ? 'own' : 'inherited')
      : undefined,
  );
</script>

<div
  class="iris-hairline-t mt-3 pt-3"
  data-global-computer-use={mode === 'global' ? '' : undefined}
  data-agent-computer-use={agentAttr}
  data-agent-host-tool-routes={mode === 'agent' ? hostToolRoutes.status : undefined}
>
  <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-2">
    <div class="min-w-[10rem] flex-1">
      <label for="{idPrefix}-computer-use" class="text-xs font-medium iris-text">
        Computer use model
      </label>
      <p class="mt-0.5 text-[11px] leading-relaxed iris-muted">
        {#if mode === 'global'}
          Temporary model for multi-step browser and desktop tool loops. Updates connected,
          writable agents that already use the global setting.
        {:else if checking || hostToolRoutes.status === 'loading'}
          <span role="status">Checking computer-use settings on {hostName}…</span>
        {:else if hostToolRoutes.pushing}
          <span role="status">Updating {hostName}…</span>
        {:else if hostToolRoutes.status === 'unavailable'}
          <span role="status">Could not verify computer-use settings on {hostName}.</span>
        {:else if hostToolRoutes.pushError}
          Current setting on {hostName}. The update is unconfirmed.
        {:else if hostToolRoutes.status === 'absent'}
          {hasOwnOverride ? 'Set for this agent (saved in Iris).' : 'Inherited from All agents (saved in Iris).'}
        {:else if source === 'host'}
          <span data-agent-computer-use-host-differs>
            Configured directly on {hostName}. Differs from Iris settings.
          </span>
        {:else if source === 'global'}
          Inherited from All agents.
        {:else}
          Set for this agent.
        {/if}
      </p>
    </div>

    <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {#if mode === 'agent' && hostToolRoutes.status === 'unavailable' && !loadError && onRefresh}
        <button type="button" class="iris-control px-2 py-1 text-[11px]" onclick={onRefresh}>
          Try again
        </button>
      {:else if editable}
        <ModelPicker
          triggerId="{idPrefix}-computer-use"
          title="Computer use model for {subject}"
          {sourceNote}
          defaultOption={{
            label: 'Off — use default model',
            hint: 'Keep the conversation on its current model during computer-use steps.',
          }}
          currentModel={enabledModel?.model ?? null}
          currentProvider={enabledModel?.provider ?? null}
          showReasoning={true}
          allowInheritEffort={true}
          reasoningEffort={enabledModel ? value.reasoningEffort : null}
          {options}
          {loading}
          {loadError}
          {favorites}
          disabled={busy}
          triggerClass="iris-control flex min-w-0 max-w-[20rem] items-center justify-between gap-2 px-2.5 py-1.5 text-left text-xs"
          triggerAriaLabel={triggerAria}
          {onRefresh}
          {onToggleFavorite}
          onSelect={(selection) => {
            if (!selection) {
              update({ enabled: false, model: null, reasoningEffort: null });
              return;
            }
            update({
              enabled: true,
              model: { provider: selection.provider, model: selection.model },
              reasoningEffort: parseReasoningEffort(selection.reasoningEffort) ?? null,
            });
          }}
        />
        {#if mode === 'agent' && source === 'host' && onAdoptHost}
          <button
            type="button"
            class="iris-control shrink-0 px-2 py-1 text-[11px]"
            title="Save this as the agent's computer-use setting in Iris without changing {hostName}"
            data-agent-adopt-computer-use
            onclick={() => void onAdoptHost()}
          >
            Keep host setting
          </button>
        {/if}
        {#if mode === 'agent' && onClearOverride && (source === 'agent' || source === 'host' || (hostToolRoutes.status === 'absent' && hasOwnOverride))}
          <button
            type="button"
            class="iris-control shrink-0 px-2 py-1 text-[11px]"
            title={globalSummary}
            aria-label="Use the global computer-use setting for {subject}"
            data-agent-clear-computer-use
            onclick={() => void onClearOverride()}
          >
            Use global
          </button>
        {/if}
      {:else if mode === 'agent' && hostToolRoutes.status === 'ready'}
        <span class="text-xs iris-muted" data-agent-computer-use-readonly>
          {computerUseSummary(hostToolRoutes.route)}
        </span>
      {/if}
    </div>
  </div>

  {#if enabled && editable}
    <div class="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-2 text-[11px] iris-muted" data-computer-use-controls>
      <label class="flex items-center gap-2">
        <span class="iris-text">When to switch</span>
        <select
          class="iris-control rounded-lg px-2 py-1 text-xs"
          aria-label="When to switch to computer use model for {subject}"
          data-computer-use-activation
          value={value.activation}
          disabled={busy}
          onchange={(e) =>
            update({
              activation:
                (e.currentTarget as HTMLSelectElement).value === 'immediate'
                  ? 'immediate'
                  : 'second_call',
            })}
        >
          {#each ACTIVATION_OPTIONS as opt (opt.value)}
            <option value={opt.value}>{opt.label}</option>
          {/each}
        </select>
      </label>

      {#if mode === 'global'}
        <label class="flex cursor-pointer items-center gap-1.5 select-none">
          <input
            type="checkbox"
            class="accent-[var(--accent)]"
            data-computer-use-builtin
            checked={value.includeBuiltinTools}
            disabled={busy}
            onchange={(e) =>
              update({ includeBuiltinTools: (e.currentTarget as HTMLInputElement).checked })}
          />
          <span class="iris-text">Built-in browser &amp; computer-use tools</span>
        </label>
      {/if}
    </div>

    {#if mode === 'agent'}
      <details class="mt-2.5 rounded-lg border border-white/10 px-3 py-2" data-computer-use-scope>
        <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-[11px] font-medium iris-text select-none">
          <span>Tools &amp; MCP scope</span>
          <span class="font-normal iris-dim" data-computer-use-scope-summary>{scopeSummary}</span>
        </summary>

        <div class="mt-2.5 space-y-3 text-[11px]">
          <label class="flex cursor-pointer items-center gap-2 select-none">
            <input
              type="checkbox"
              class="accent-[var(--accent)]"
              data-computer-use-builtin
              checked={value.includeBuiltinTools}
              disabled={busy}
              onchange={(e) =>
                update({ includeBuiltinTools: (e.currentTarget as HTMLInputElement).checked })}
            />
            <span class="iris-text">Built-in browser &amp; computer-use toolsets</span>
          </label>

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
                  <label
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1 text-[11px] transition-colors select-none {checked
                      ? 'border-[var(--accent)]/60 bg-[var(--accent-soft)] iris-ink'
                      : 'border-white/10 iris-muted hover:border-white/20'}"
                    data-computer-use-mcp={server.name}
                  >
                    <input
                      type="checkbox"
                      class="accent-[var(--accent)]"
                      {checked}
                      disabled={busy}
                      onchange={() => toggleMcpServer(server.name)}
                    />
                    <span class="font-mono">{server.name}</span>
                    {#if !server.enabled}
                      <span class="iris-dim">(disabled)</span>
                    {/if}
                  </label>
                {/each}
                {#each extraSavedMcp as savedName (savedName)}
                  <label
                    class="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[var(--accent)]/60 bg-[var(--accent-soft)] px-2 py-1 text-[11px] iris-ink select-none"
                    data-computer-use-mcp={savedName}
                  >
                    <input
                      type="checkbox"
                      class="accent-[var(--accent)]"
                      checked={true}
                      disabled={busy}
                      onchange={() => toggleMcpServer(savedName)}
                    />
                    <span class="font-mono">{savedName}</span>
                    <span class="iris-dim">(not listed)</span>
                  </label>
                {/each}
              </div>
            {/if}
          </div>

          <div class="grid gap-2.5 sm:grid-cols-2">
            <label class="block">
              <span class="font-medium iris-text">Additional tool names</span>
              <input
                type="text"
                class="iris-input mt-1 w-full px-2 py-1 font-mono text-[11px]"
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
              <span class="mt-0.5 block text-[10px] iris-dim">
                Comma-separated exact names or globs that trigger this route.
              </span>
            </label>

            <label class="block">
              <span class="font-medium iris-text">Exit / release tool names</span>
              <input
                type="text"
                class="iris-input mt-1 w-full px-2 py-1 font-mono text-[11px]"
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
              <span class="mt-0.5 block text-[10px] iris-dim">
                Comma-separated tools that restore the primary model right away.
              </span>
            </label>
          </div>
        </div>
      </details>
    {/if}
  {/if}

  {#if warning}
    <p
      class="mt-1.5 text-[11px]"
      data-global-warning={mode === 'global' ? 'computer-use' : undefined}
      data-agent-warning={mode === 'agent' ? 'computer-use' : undefined}
    >
      <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">{warning.badge}</span>
      <span class="iris-muted">{warning.message}</span>
    </p>
  {/if}

  {#if mode === 'agent' && hostToolRoutes.status === 'absent'}
    <p class="mt-1.5 text-[11px] leading-relaxed iris-dim" role="status" data-agent-computer-use-absent>
      Settings are saved in Iris, but {hostName} needs the Iris gateway bridge and Hermes
      <code class="iris-ink">tool_routes</code> support to sync and activate computer-use routing.
    </p>
  {:else if mode === 'agent' && hostToolRoutes.status === 'ready' && !hostToolRoutes.supported}
    <p class="mt-1.5 text-[11px] leading-relaxed iris-muted" role="status" data-agent-computer-use-unsupported>
      <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">Needs Hermes update</span>
      Settings are saved in Iris{hostToolRoutes.writable ? ` and synced to ${hostName}` : ''}, but
      the Hermes build on {hostName} does not support <code class="iris-ink">tool_routes</code> yet.
    </p>
  {:else if mode === 'agent' && hostToolRoutes.status === 'ready' && !hostToolRoutes.pushing}
    <p
      class="mt-1.5 text-[11px] leading-relaxed iris-dim"
      data-agent-host-tool-routes-in-sync={source !== 'host' ? '' : undefined}
    >
      In use on {hostName}.
      {#if !hostToolRoutes.writable}
        Read-only. This host cannot save changes from Iris.
      {/if}
    </p>
  {/if}

  {#if mode === 'agent' && hostToolRoutes.pushError && !hostToolRoutes.pushing}
    <div class="mt-1.5 text-[11px] iris-muted" role="status" data-agent-host-computer-use-error>
      Saved in Iris. Could not update {hostName}. {hostToolRoutes.pushError}
      {#if editable && onRetry}
        <button
          type="button"
          class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-[11px]"
          onclick={() => void onRetry()}
        >
          Retry with {retrySummary}
        </button>
      {/if}
    </div>
  {/if}
</div>

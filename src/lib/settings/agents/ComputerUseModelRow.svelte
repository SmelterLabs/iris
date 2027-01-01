<script lang="ts">
  import ModelPicker from '../../components/ModelPicker.svelte';
  import Switch from '../Switch.svelte';
  import { modelAccessibleName } from '../../modelDisplay';
  import { parseReasoningEffort } from '../../reasoningEffort';
  import type {
    ComputerUseActivation,
    ComputerUseRouteConfig,
    FavoriteModel,
    ModelOptionsResponse,
  } from '../../types';
  import type { ModelSource } from '../../agentModels';
  import ComputerUseToolsEditor from './ComputerUseToolsEditor.svelte';
  import {
    computerUseSummary,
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
    /** Hide the inline Tools & MCP scope disclosure when rendered separately under Advanced. */
    hideScope?: boolean;
    /** Use the agent page's three-state wording (Following Models / Changed for X · Reset / Set on the gateway). */
    agentPageWording?: boolean;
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
    hideScope = false,
    agentPageWording = false,
  }: Props = $props();

  const enabled = $derived(Boolean(value.enabled && value.model));
  const enabledModel = $derived(enabled ? value.model : null);

  const editable = $derived(
    mode === 'global'
      ? true
      : hostToolRoutes.status === 'ready' && hostToolRoutes.writable && !hostToolRoutes.pushing,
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

  function update(patch: Partial<ComputerUseRouteConfig>) {
    void onChange({ ...value, ...patch });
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
  class="px-4 py-3.5"
  data-setting-row
  data-global-computer-use={mode === 'global' ? '' : undefined}
  data-agent-computer-use={agentAttr}
  data-agent-host-tool-routes={mode === 'agent' ? hostToolRoutes.status : undefined}
>
  <div class="flex flex-wrap items-center justify-between gap-x-5 gap-y-2.5">
    <div class="min-w-[12rem] flex-1">
      <label for="{idPrefix}-computer-use" class="text-scaled-[13px] font-medium iris-ink">
        Computer use model
      </label>
      <p class="mt-0.5 text-xs leading-relaxed iris-muted">
        {#if mode === 'global'}
          Temporary model for multi-step browser and desktop tool loops.
        {:else if checking || hostToolRoutes.status === 'loading'}
          <span role="status">Checking computer-use settings on {hostName}…</span>
        {:else if hostToolRoutes.pushing}
          <span role="status">Updating {hostName}…</span>
        {:else if hostToolRoutes.status === 'unavailable'}
          <span role="status">Could not verify computer-use settings on {hostName}.</span>
        {:else if hostToolRoutes.pushError}
          Current setting on {hostName}. The update is unconfirmed.
        {:else if source === 'host'}
          {#if agentPageWording}
            <span data-agent-computer-use-host-differs>Set on the gateway.</span>
          {:else}
            <span data-agent-computer-use-host-differs>
              Configured directly on {hostName}. Differs from Iris settings.
            </span>
          {/if}
        {:else if source === 'global'}
          {agentPageWording ? 'Following Models' : 'Inherited from All agents.'}
        {:else if agentPageWording}
          Changed for {subject}
          {#if editable && onClearOverride}
            ·
            <button
              type="button"
              class="iris-accent-ink hover:underline"
              title={globalSummary}
              aria-label="Reset computer use model for {subject} to follow Models"
              data-agent-clear-computer-use
              onclick={() => void onClearOverride()}
            >
              Reset
            </button>
          {/if}
        {:else}
          Set for this agent.
        {/if}
      </p>
    </div>

    <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {#if mode === 'agent' && hostToolRoutes.status === 'unavailable' && !loadError && onRefresh}
        <button type="button" class="iris-control px-2 py-1 text-scaled-[11px]" onclick={onRefresh}>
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
            class="iris-control shrink-0 px-2.5 py-1 text-xs"
            title="Save this as the agent's computer-use setting in Iris without changing {hostName}"
            data-agent-adopt-computer-use
            onclick={() => void onAdoptHost()}
          >
            {agentPageWording ? 'Keep it' : 'Keep host setting'}
          </button>
        {/if}
        {#if mode === 'agent' && onClearOverride && (source === 'host' || (!agentPageWording && source === 'agent'))}
          <button
            type="button"
            class="iris-control shrink-0 px-2.5 py-1 text-xs"
            title={globalSummary}
            aria-label="Use Iris's computer-use setting for {subject}"
            data-agent-clear-computer-use
            onclick={() => void onClearOverride()}
          >
            {agentPageWording ? "Use Iris's" : 'Use global'}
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
    <div class="mt-2.5 flex flex-wrap items-center gap-x-5 gap-y-2 text-scaled-[11px] iris-muted" data-computer-use-controls>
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
        <div class="flex items-center gap-2 select-none">
          <Switch
            label="Built-in browser & computer-use tools"
            checked={value.includeBuiltinTools}
            disabled={busy}
            data-computer-use-builtin
            onChange={(includeBuiltinTools) => update({ includeBuiltinTools })}
          />
          <span class="text-xs iris-text">Built-in browser &amp; computer-use tools</span>
        </div>
      {/if}
    </div>

    {#if mode === 'agent' && !hideScope}
      <details class="mt-2.5 rounded-lg border border-white/10 px-3 py-2" data-computer-use-scope>
        <summary class="flex cursor-pointer flex-wrap items-center justify-between gap-2 text-xs font-medium iris-text select-none">
          <span>Tools &amp; MCP scope</span>
          <span class="font-normal iris-dim" data-computer-use-scope-summary>{scopeSummary}</span>
        </summary>

        <div class="mt-2.5">
          <ComputerUseToolsEditor
            {subject}
            {value}
            availableScopes={hostToolRoutes.availableScopes}
            {busy}
            onChange={update}
          />
        </div>
      </details>
    {/if}
  {/if}

  {#if warning}
    <p
      class="mt-1.5 text-scaled-[11px]"
      data-global-warning={mode === 'global' ? 'computer-use' : undefined}
      data-agent-warning={mode === 'agent' ? 'computer-use' : undefined}
    >
      <span class="iris-tint-warn rounded px-1.5 py-0.5 font-medium">{warning.badge}</span>
      <span class="iris-muted">{warning.message}</span>
    </p>
  {/if}

  {#if mode === 'agent' && hostToolRoutes.status === 'ready' && !hostToolRoutes.pushing}
    <p
      class="mt-1.5 text-scaled-[11px] leading-relaxed iris-dim"
      data-agent-host-tool-routes-in-sync={source !== 'host' ? '' : undefined}
    >
      In use on {hostName}.
      {#if !hostToolRoutes.writable}
        Read-only. This host cannot save changes from Iris.
      {/if}
    </p>
  {/if}

  {#if mode === 'agent' && hostToolRoutes.pushError && !hostToolRoutes.pushing}
    <div class="mt-1.5 text-scaled-[11px] iris-muted" role="status" data-agent-host-computer-use-error>
      Saved in Iris. Could not update {hostName}. {hostToolRoutes.pushError}
      {#if editable && onRetry}
        <button
          type="button"
          class="iris-control ml-1 max-w-full break-words px-2 py-0.5 text-scaled-[11px]"
          onclick={() => void onRetry()}
        >
          Retry with {retrySummary}
        </button>
      {/if}
    </div>
  {/if}
</div>

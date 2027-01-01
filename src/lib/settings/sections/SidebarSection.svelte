<script lang="ts">
  import type { AgentConfig, GroupByDial, OrderByDial } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import {
    DENSITY_OPTIONS,
    GROUP_BY_OPTIONS,
    ORDER_BY_OPTIONS,
    VIEW_LABELS,
    orderDirectionOptions,
    projectOrderModeOptions,
  } from '../options';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import SmartFoldersEditor from '../SmartFoldersEditor.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, config, onUiChange }: SettingsSectionProps = $props();

  const startupAgentMissing = $derived(
    ui.startupAgentId !== null && !config.agents.some((a) => a.id === ui.startupAgentId),
  );

  function agentLabel(agent: AgentConfig): string {
    return `${agent.name}${agent.profile ? ` (/p/${agent.profile})` : ' (root)'}`;
  }
</script>

<SettingGroup title="Session list">
  <SettingRow
    label={VIEW_LABELS.grouping}
    description="How the session list is divided into groups."
    controlId="settings-group-by"
  >
    <select
      id="settings-group-by"
      class="iris-control px-2.5 py-1.5 text-xs"
      value={ui.groupBy}
      onchange={(e) => onUiChange({ groupBy: e.currentTarget.value as GroupByDial })}
    >
      {#each GROUP_BY_OPTIONS as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
  </SettingRow>

  <SettingRow
    label={VIEW_LABELS.ordering}
    description="The order of sessions inside each group."
    controlId="settings-order-by"
  >
    <select
      id="settings-order-by"
      class="iris-control px-2.5 py-1.5 text-xs"
      value={ui.orderBy}
      onchange={(e) => onUiChange({ orderBy: e.currentTarget.value as OrderByDial })}
    >
      {#each ORDER_BY_OPTIONS as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
  </SettingRow>

  <SettingRow label={VIEW_LABELS.order}>
    <ChoiceGroup
      label={VIEW_LABELS.order}
      value={ui.orderDirection}
      choices={orderDirectionOptions(ui.orderBy)}
      onChange={(orderDirection) => onUiChange({ orderDirection })}
    />
  </SettingRow>

  <SettingRow
    label={VIEW_LABELS.projectOrder}
    description="Used while sessions are grouped by project."
  >
    <ChoiceGroup
      label={VIEW_LABELS.projectOrder}
      value={ui.projectOrderMode}
      choices={projectOrderModeOptions(ui.orderBy)}
      onChange={(projectOrderMode) => onUiChange({ projectOrderMode })}
    />
  </SettingRow>

  <SettingRow
    label="Session list density"
    description="Comfortable shows two lines; Compact shows one. On this device."
  >
    <ChoiceGroup
      label="Session list density"
      value={ui.density}
      choices={DENSITY_OPTIONS}
      onChange={(density) => onUiChange({ density })}
    />
  </SettingRow>

  <SettingRow
    label="Open the sidebar on"
    description="The agent filter selected when Iris opens."
    controlId="settings-startup-agent"
  >
    <select
      id="settings-startup-agent"
      class="iris-control max-w-full px-2.5 py-1.5 text-xs"
      value={ui.startupAgentId ?? ''}
      onchange={(e) => onUiChange({ startupAgentId: e.currentTarget.value || null })}
    >
      <option value="">All agents</option>
      {#each config.hosts as host (host.id)}
        {@const hostAgents = config.agents.filter((a) => a.hostId === host.id)}
        {#if hostAgents.length > 0}
          <optgroup label={host.name}>
            {#each hostAgents as agent (agent.id)}
              <option value={agent.id}>{agentLabel(agent)}</option>
            {/each}
          </optgroup>
        {/if}
      {/each}
      {#if startupAgentMissing}
        <option value={ui.startupAgentId}>{ui.startupAgentId} (no longer available)</option>
      {/if}
    </select>
    {#snippet below()}
      {#if startupAgentMissing}
        <p class="flex w-full flex-wrap items-center gap-2 text-xs">
          <span class="iris-tint-warn rounded px-1.5 py-0.5 text-scaled-[11px] font-medium">No longer available</span>
          <span class="iris-muted">The agent “{ui.startupAgentId}” was removed. The sidebar opens on All agents instead.</span>
          <button
            type="button"
            class="iris-control px-2 py-0.5 text-xs"
            onclick={() => onUiChange({ startupAgentId: null })}
          >
            Clear
          </button>
        </p>
      {/if}
    {/snippet}
  </SettingRow>
</SettingGroup>

<SmartFoldersEditor folders={ui.smartFolders} onSave={(smartFolders) => onUiChange({ smartFolders })} />

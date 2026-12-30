<script lang="ts">
  import type { GroupByDial, OrderByDial } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import {
    GROUP_BY_OPTIONS,
    ORDER_BY_OPTIONS,
    VIEW_LABELS,
    projectOrderModeOptions,
  } from '../options';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import SmartFoldersEditor from '../SmartFoldersEditor.svelte';
  import Switch from '../Switch.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();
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

  <SettingRow
    label={VIEW_LABELS.reverseOrder}
    description="Off puts the newest first, or Z before A. On puts the oldest first, or A before Z."
  >
    <Switch
      label={VIEW_LABELS.reverseOrder}
      checked={ui.orderDirection === 'asc'}
      onChange={(on) => onUiChange({ orderDirection: on ? 'asc' : 'desc' })}
    />
  </SettingRow>

  <SettingRow
    label={VIEW_LABELS.projectOrder}
    description="With sessions grouped by project: Manual keeps the order you arranged by dragging project rows in the sidebar. Most recent first puts the project with the most recently updated session on top; it reads By name, and lists projects by name, while Ordering is Name or Project. Your manual order is kept for when you switch back."
  >
    <ChoiceGroup
      label={VIEW_LABELS.projectOrder}
      value={ui.projectOrderMode}
      choices={projectOrderModeOptions(ui.orderBy)}
      onChange={(projectOrderMode) => onUiChange({ projectOrderMode })}
    />
  </SettingRow>
</SettingGroup>

<SmartFoldersEditor folders={ui.smartFolders} onSave={(smartFolders) => onUiChange({ smartFolders })} />

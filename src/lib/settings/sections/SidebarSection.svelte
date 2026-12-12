<script lang="ts">
  import type { GroupByDial, OrderByDial } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import {
    GROUP_BY_OPTIONS,
    ORDER_BY_OPTIONS,
    ORDER_DIRECTION_OPTIONS,
    PROJECT_ORDER_MODE_OPTIONS,
  } from '../options';
  import SettingRow from '../SettingRow.svelte';
  import SmartFoldersEditor from '../SmartFoldersEditor.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();
</script>

<SettingRow
  label="Group sessions by"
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
  label="Sort sessions by"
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
  label="Sort direction"
  description="Descending puts the newest (or last in the alphabet) first."
>
  <ChoiceGroup
    label="Sort direction"
    value={ui.orderDirection}
    choices={ORDER_DIRECTION_OPTIONS}
    onChange={(orderDirection) => onUiChange({ orderDirection })}
  />
</SettingRow>

<SettingRow
  label="Project order"
  description="With sessions grouped by project: Manual keeps the order you arranged by dragging project rows in the sidebar. Most recent first puts the project with the most recently updated session on top, and keeps your manual order for when you switch back."
>
  <ChoiceGroup
    label="Project order"
    value={ui.projectOrderMode}
    choices={PROJECT_ORDER_MODE_OPTIONS}
    onChange={(projectOrderMode) => onUiChange({ projectOrderMode })}
  />
</SettingRow>

<SmartFoldersEditor folders={ui.smartFolders} onSave={(smartFolders) => onUiChange({ smartFolders })} />

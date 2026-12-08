<script lang="ts">
  import type { GroupByDial, OrderByDial } from '../../types';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import { GROUP_BY_OPTIONS, ORDER_BY_OPTIONS, ORDER_DIRECTION_OPTIONS } from '../options';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();

  const hasCustomProjectOrder = $derived(ui.projectOrder.length > 0);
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
  description={hasCustomProjectOrder
    ? 'Project groups are in the order you arranged them. Resetting returns them to automatic order.'
    : 'Project groups are in automatic order. Drag a project header in the sidebar to arrange them.'}
>
  <button
    type="button"
    class="iris-control px-3 py-1.5 text-xs disabled:opacity-50"
    disabled={!hasCustomProjectOrder}
    onclick={() => onUiChange({ projectOrder: [] })}
  >
    Reset project order
  </button>
</SettingRow>

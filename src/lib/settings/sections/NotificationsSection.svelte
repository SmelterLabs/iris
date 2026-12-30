<script lang="ts">
  import AlertSettings from '../AlertSettings.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();
</script>

<AlertSettings muted={ui.mutedAlerts} onChange={(mutedAlerts) => onUiChange({ mutedAlerts })} />

<script lang="ts">
  import { viewport } from '../../compactViewport.svelte';
  import { CHAT_WIDTH_OPTIONS, chatWidthOption } from '../../chatWidth';
  import { MENU_TRANSPARENCY_OPTIONS } from '../../menuGlass';
  import SidebarIcon from '../../components/SidebarIcon.svelte';
  import { detectPlatform } from '../../shortcuts';
  import {
    HIDEABLE_STATUS_ITEMS,
    isStatusBarItemVisible,
    setStatusBarItemVisible,
  } from '../../statusBar';
  import { TEXT_ZOOM_MAX, TEXT_ZOOM_MIN, formatTextZoom } from '../../textZoom';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import Switch from '../Switch.svelte';
  import TextSizeControl from '../TextSizeControl.svelte';
  import ThemePicker from '../ThemePicker.svelte';
  import UsageSourceRow from '../UsageSourceRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();

  const widthChoices = CHAT_WIDTH_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const menuTransparencyChoices = MENU_TRANSPARENCY_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const sizeRange = `${formatTextZoom(TEXT_ZOOM_MIN)} to ${formatTextZoom(TEXT_ZOOM_MAX)}`;
  const platform = detectPlatform();
  const modifier = platform === 'mac' ? 'Cmd' : 'Ctrl';

  const statusPrefs = $derived({
    hiddenItems: ui.statusBarHiddenItems ?? (ui.statusBarGpu === false ? ['gpu'] : []),
    showAccountUsage: ui.statusBarAccountUsage,
  });

  const shownItemCount = $derived(
    HIDEABLE_STATUS_ITEMS.filter((item) => isStatusBarItemVisible(item.id, statusPrefs)).length,
  );

  function toggleStatusItem(id: string, visible: boolean) {
    const next = setStatusBarItemVisible(statusPrefs, id, visible);
    void onUiChange({
      statusBarHiddenItems: next.hiddenItems,
      statusBarAccountUsage: next.showAccountUsage,
    });
  }
</script>

<SettingGroup title="Theme">
  <ThemePicker value={ui.theme} onChange={(theme) => onUiChange({ theme })} />

  <SettingRow
    label="Menu transparency"
    description="How much shows through menus and dialogs."
  >
    <ChoiceGroup
      label="Menu transparency"
      value={ui.menuTransparency}
      choices={menuTransparencyChoices}
      onChange={(menuTransparency) => onUiChange({ menuTransparency })}
    />
  </SettingRow>
</SettingGroup>

<SettingGroup title="Size">
  <SettingRow
    label="Chat width"
    description={chatWidthOption(ui.chatWidth).description}
  >
    <ChoiceGroup
      label="Chat width"
      value={ui.chatWidth}
      choices={widthChoices}
      onChange={(chatWidth) => onUiChange({ chatWidth })}
    />
  </SettingRow>

  <SettingRow
    label="Chat text size"
    description={viewport.compact
      ? `${sizeRange}.`
      : `Or hold ${modifier} and scroll over the chat.`}
  >
    <TextSizeControl
      label="Chat text size"
      value={ui.chatTextSize}
      onChange={(chatTextSize) => onUiChange({ chatTextSize })}
    />
  </SettingRow>

  <SettingRow
    label="Sidebar text size"
    description={viewport.compact
      ? `${sizeRange}.`
      : `Or hold ${modifier} and scroll over the sidebar.`}
  >
    <TextSizeControl
      label="Sidebar text size"
      value={ui.sidebarTextSize}
      onChange={(sidebarTextSize) => onUiChange({ sidebarTextSize })}
    />
  </SettingRow>
</SettingGroup>

<!-- A phone has no status bar: its readings are the Status page. -->
{#if !viewport.compact}
<SettingGroup title="Status bar">
  <SettingRow
    label="Show the status bar"
    description="The line along the bottom of the window."
  >
    <Switch
      label="Show the status bar"
      checked={ui.statusBarVisible}
      onChange={(statusBarVisible) => onUiChange({ statusBarVisible })}
    />
  </SettingRow>

  <details
    class="iris-setting-disclosure {ui.statusBarVisible ? '' : 'opacity-60'}"
    data-status-bar-items
  >
    <summary class="iris-setting-disclosure-summary" data-setting-row>
      <div class="min-w-0 flex-1">
        <div class="text-[13px] font-medium leading-[1.35] iris-ink">What it shows</div>
        <p class="mt-0.5 text-xs leading-[1.45] iris-muted">
          GPU status, tokens, speed, versions and {HIDEABLE_STATUS_ITEMS.length - 4} more.
        </p>
      </div>
      <div class="ml-auto flex shrink-0 items-center gap-2">
        <span class="iris-pill px-2 py-0.5 text-[11px] iris-muted" data-status-bar-count>
          {shownItemCount} of {HIDEABLE_STATUS_ITEMS.length} on
        </span>
        <SidebarIcon name="chevron" size={12} class="iris-setting-disclosure-chevron shrink-0" />
      </div>
    </summary>
    <div class="iris-setting-disclosure-body">
      {#each HIDEABLE_STATUS_ITEMS as item (item.id)}
        <SettingRow label={item.title} sub>
          <Switch
            label={item.title}
            checked={isStatusBarItemVisible(item.id, statusPrefs)}
            onChange={(visible) => toggleStatusItem(item.id, visible)}
          />
        </SettingRow>
      {/each}
    </div>
  </details>

  <UsageSourceRow value={ui.usageSource ?? ''} onChange={(usageSource) => onUiChange({ usageSource })} />
</SettingGroup>
{/if}

<script lang="ts">
  import { viewport } from '../../compactViewport.svelte';
  import { CHAT_WIDTH_OPTIONS, chatWidthOption } from '../../chatWidth';
  import { MENU_TRANSPARENCY_OPTIONS, menuTransparencyOption } from '../../menuGlass';
  import { detectPlatform, formatChord, shortcutKeys, type ShortcutId } from '../../shortcuts';
  import { TEXT_ZOOM_MAX, TEXT_ZOOM_MIN, formatTextZoom } from '../../textZoom';
  import { THEME_OPTIONS, themeOption } from '../../theme.svelte';
  import { ACTIVITY_DETAIL_OPTIONS, activityDetailOption } from '../../transcript';
  import AlertSettings from '../AlertSettings.svelte';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import { DENSITY_OPTIONS } from '../options';
  import SettingGroup from '../SettingGroup.svelte';
  import SettingRow from '../SettingRow.svelte';
  import Switch from '../Switch.svelte';
  import TextSizeControl from '../TextSizeControl.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();

  const themeChoices = THEME_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const widthChoices = CHAT_WIDTH_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const sizeRange = `${formatTextZoom(TEXT_ZOOM_MIN)} to ${formatTextZoom(TEXT_ZOOM_MAX)}`;
  const platform = detectPlatform();
  const modifier = platform === 'mac' ? 'Cmd' : 'Ctrl';
  const firstKey = (id: ShortcutId) => formatChord(shortcutKeys(id)[0], platform);
  const sizeKeys = `${firstKey('app.textSizeIncrease')}, ${firstKey('app.textSizeDecrease')} and ${firstKey('app.textSizeReset')}`;
  const activityChoices = ACTIVITY_DETAIL_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const menuTransparencyChoices = MENU_TRANSPARENCY_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));
</script>

<SettingGroup title="Theme">
  <SettingRow label="Theme" description="{themeOption(ui.theme).description} Each device keeps its own choice.">
    <ChoiceGroup label="Theme" value={ui.theme} choices={themeChoices} onChange={(theme) => onUiChange({ theme })} />
  </SettingRow>

  <SettingRow
    label="Menu transparency"
    description="{menuTransparencyOption(ui.menuTransparency).description} This covers popup menus, the model picker, the command list of the message box and dialogs. If the system is set to reduce transparency or increase contrast, they are always solid."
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
    description="{chatWidthOption(ui.chatWidth).description} The message box is as wide as a long reply, and both shrink to fit smaller spaces."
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
    description="Size of the transcript and the message box, {sizeRange}.{viewport.compact ? '' : ` Hold ${modifier} and turn the mouse wheel over the chat to change it there.`} The chat width stays the same."
  >
    <TextSizeControl
      label="Chat text size"
      value={ui.chatTextSize}
      onChange={(chatTextSize) => onUiChange({ chatTextSize })}
    />
  </SettingRow>

  <SettingRow
    label="Sidebar text size"
    description="Size of the session list, {sizeRange}, separate from the chat.{viewport.compact ? '' : ` Hold ${modifier} and turn the mouse wheel over the sidebar. ${sizeKeys} make whichever of the two you last pointed at larger, smaller or 100% again.`}"
  >
    <TextSizeControl
      label="Sidebar text size"
      value={ui.sidebarTextSize}
      onChange={(sidebarTextSize) => onUiChange({ sidebarTextSize })}
    />
  </SettingRow>
</SettingGroup>

<SettingGroup title="Display">
  <SettingRow
    label="Activity detail"
    description="{activityDetailOption(ui.activityDetail).description} Activity is the agent's tool calls, reasoning and status updates. A summary line you open or close yourself stays the way you left it."
  >
    <ChoiceGroup
      label="Activity detail"
      value={ui.activityDetail}
      choices={activityChoices}
      onChange={(activityDetail) => onUiChange({ activityDetail })}
    />
  </SettingRow>

  <SettingRow
    label="Show message timestamps"
    description="A small time under each of your messages (when it was sent) and at the top of each reply (when it was finished).{viewport.compact ? '' : ' Hover a time, or reach it with the keyboard, for the full date and time.'}"
  >
    <Switch
      label="Show message timestamps"
      checked={ui.showMessageTimestamps}
      onChange={(showMessageTimestamps) => onUiChange({ showMessageTimestamps })}
    />
  </SettingRow>

  <SettingRow
    label="Show message usage"
    description="A compact token usage pill on replies with reported token counts. {viewport.compact ? 'Tap' : 'Click'} it to inspect context and usage details."
  >
    <Switch
      label="Show message usage"
      checked={ui.showMessageUsage}
      onChange={(showMessageUsage) => onUiChange({ showMessageUsage })}
    />
  </SettingRow>

  <SettingRow
    label="Session list density"
    description="Comfortable shows two lines for each session. Compact shows one."
  >
    <ChoiceGroup
      label="Session list density"
      value={ui.density}
      choices={DENSITY_OPTIONS}
      onChange={(density) => onUiChange({ density })}
    />
  </SettingRow>
</SettingGroup>

<!-- A phone has no status bar: its readings are the Status page. -->
{#if !viewport.compact}
<SettingGroup title="Status bar">
  <SettingRow
    label="Status bar"
    description="The line along the bottom of the window with gateway status, prompt cache state, tokens per second, and the Iris version."
  >
    <Switch
      label="Status bar"
      checked={ui.statusBarVisible}
      onChange={(statusBarVisible) => onUiChange({ statusBarVisible })}
    />
  </SettingRow>

  <SettingRow
    label="Status bar GPU status"
    description="Show NVIDIA GPU utilization and video memory for the current chat host. Open the indicator to see all connected GPUs."
    sub
  >
    <Switch
      label="Status bar GPU status"
      checked={ui.statusBarGpu !== false}
      onChange={(statusBarGpu) => onUiChange({ statusBarGpu })}
    />
  </SettingRow>

  <SettingRow
    label="Status bar account usage"
    description="Show an optional Used strip on the right side of the status bar with provider icons, quota percentages, and a manual refresh button."
    sub
  >
    <Switch
      label="Status bar account usage"
      checked={ui.statusBarAccountUsage}
      onChange={(statusBarAccountUsage) => onUiChange({ statusBarAccountUsage })}
    />
  </SettingRow>
</SettingGroup>
{/if}

<AlertSettings muted={ui.mutedAlerts} onChange={(mutedAlerts) => onUiChange({ mutedAlerts })} />

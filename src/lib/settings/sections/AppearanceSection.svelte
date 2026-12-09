<script lang="ts">
  import { CHAT_WIDTH_OPTIONS, chatWidthOption } from '../../chatWidth';
  import { ACTIVITY_DETAIL_OPTIONS, activityDetailOption } from '../../transcript';
  import ChoiceGroup from '../ChoiceGroup.svelte';
  import { DENSITY_OPTIONS } from '../options';
  import SettingRow from '../SettingRow.svelte';
  import type { SettingsSectionProps } from '../types';

  let { ui, onUiChange }: SettingsSectionProps = $props();

  const widthChoices = CHAT_WIDTH_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const activityChoices = ACTIVITY_DETAIL_OPTIONS.map((option) => ({
    value: option.id,
    label: option.label,
    title: option.description,
  }));

  const statusBarChoices: { value: 'show' | 'hide'; label: string }[] = [
    { value: 'show', label: 'Show' },
    { value: 'hide', label: 'Hide' },
  ];
</script>

<SettingRow
  label="Chat width"
  description="{chatWidthOption(ui.chatWidth).description} The transcript and the message box share this width. It is measured inside the chat area, so a wide sidebar or a small window narrows it."
>
  <ChoiceGroup
    label="Chat width"
    value={ui.chatWidth}
    choices={widthChoices}
    onChange={(chatWidth) => onUiChange({ chatWidth })}
  />
</SettingRow>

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

<SettingRow
  label="Status bar"
  description="The line along the bottom of the window with the session's context usage, prompt cache state and tokens per second, and the Iris version."
>
  <ChoiceGroup
    label="Status bar"
    value={ui.statusBarVisible ? 'show' : 'hide'}
    choices={statusBarChoices}
    onChange={(choice) => onUiChange({ statusBarVisible: choice === 'show' })}
  />
</SettingRow>

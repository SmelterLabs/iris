<script lang="ts">
  import {
    ALERT_KINDS,
    alertAccess,
    alertHealth,
    allowAlerts,
    checkAlertAccess,
    raiseAlert,
    type AlertKind,
  } from '../alerts.svelte';
  import { isTauriRuntime } from '../transport';
  import ChoiceGroup from './ChoiceGroup.svelte';
  import SettingRow from './SettingRow.svelte';

  interface Props {
    /** The kinds turned off. */
    muted: readonly AlertKind[];
    onChange: (muted: AlertKind[]) => void;
  }

  let { muted, onChange }: Props = $props();

  let access = $state(alertAccess());
  let tested = $state(false);
  let asking = $state(false);
  const desktop = isTauriRuntime();

  // The answer can change in the system or browser settings while this page is open.
  async function check() {
    access = await checkAlertAccess().catch(() => access);
  }
  void check();

  const explanation = $derived.by(() => {
    if (access === 'insecure') {
      return 'Blocked: browsers show alerts only for pages opened over https or on this computer. Open Iris at its private https address to get them here.';
    }
    if (access === 'off-app') {
      return 'Blocked: notifications from Iris are turned off in Windows. In the Windows Settings app, open System, then Notifications, and turn on Iris in the list of apps. Then come back here.';
    }
    if (access === 'off-all') {
      return 'Blocked: notifications are turned off in Windows for every app. In the Windows Settings app, open System, then Notifications, and turn Notifications on. Then come back here.';
    }
    if (access === 'off-policy') {
      return 'Blocked: a rule set by the administrator of this computer keeps notifications turned off.';
    }
    if (access === 'unsupported') {
      return desktop
        ? 'Iris cannot show alerts on this system.'
        : 'This browser cannot show alerts from Iris.';
    }
    if (access === 'blocked') {
      return desktop
        ? 'Blocked: Iris may not show alerts at the moment. Click Allow alerts. If this message stays, your system does not let Iris show them.'
        : "Blocked: this browser was told not to show alerts from Iris. Allow notifications for this page in the browser's site settings, then come back here.";
    }
    if (access === 'ask') return 'Iris has not been allowed to show alerts yet.';
    if (alertHealth.problem) return `The last alert could not be shown: ${alertHealth.problem}`;
    return tested
      ? 'Test sent. If nothing appeared, your system may be holding alerts back: check Do not disturb and the notification settings of your system.'
      : 'Allowed. Iris alerts you when you are not looking at the chat it is about. Clicking an alert opens that chat.';
  });

  const onOff: { value: 'on' | 'off'; label: string }[] = [
    { value: 'on', label: 'On' },
    { value: 'off', label: 'Off' },
  ];
  const value = (kind: AlertKind) => (muted.includes(kind) ? 'off' : 'on');
  const set = (kind: AlertKind, choice: 'on' | 'off') =>
    onChange(ALERT_KINDS.filter((k) => (k === kind ? choice === 'off' : muted.includes(k))));

  async function allow() {
    asking = true;
    access = await allowAlerts();
    asking = false;
  }

  function test() {
    tested = true;
    void raiseAlert({ title: 'Iris', body: 'This is a test alert.', tag: 'iris-test' });
  }
</script>

<svelte:window onfocus={check} />

<SettingRow label="Alerts on this device" description={explanation}>
  {#if access === 'ready'}
    <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={test}>Send a test alert</button>
  {:else if access === 'ask' || (access === 'blocked' && desktop)}
    <button type="button" class="iris-control px-3 py-1.5 text-xs" disabled={asking} onclick={allow}>Allow alerts</button>
  {/if}
</SettingRow>

<SettingRow label="Alert when an agent needs you" description="An approval or a question is waiting.">
  <ChoiceGroup
    label="Alert when an agent needs you"
    value={value('waiting')}
    choices={onOff}
    onChange={(choice) => set('waiting', choice)}
  />
</SettingRow>

<SettingRow
  label="Alert when long work finishes"
  description="For work that ran two minutes or longer, with the agent's name and the first line of its reply."
>
  <ChoiceGroup
    label="Alert when long work finishes"
    value={value('finished')}
    choices={onOff}
    onChange={(choice) => set('finished', choice)}
  />
</SettingRow>

<SettingRow label="Alert when work fails" description="For every failure, however short the work was. Stopping an agent yourself is not a failure.">
  <ChoiceGroup
    label="Alert when work fails"
    value={value('failed')}
    choices={onOff}
    onChange={(choice) => set('failed', choice)}
  />
</SettingRow>

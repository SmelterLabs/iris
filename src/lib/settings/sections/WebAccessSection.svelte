<script lang="ts">
  import { onMount } from 'svelte';
  import { confirmDialog, quoteSubject } from '../../confirmDialog.svelte';
  import { openExternalUrl } from '../../ipc';
  import { listenEvent } from '../../transport';
  import SettingRow from '../SettingRow.svelte';
  import {
    MAX_PORT,
    MIN_PORT,
    WEB_ACCESS_CHANGED_EVENT,
    describeDevice,
    describeWebAccess,
    formatCountdown,
    getWebAccess,
    newPairingCode,
    parsePort,
    qrPath,
    removeDevices,
    removePrivateAddress,
    renameDevice,
    setStartAtLogin,
    setUpPrivateAddress,
    setWebAccess,
    spellCode,
    type PairedDevice,
    type WebAccessInfo,
  } from '../webAccess';

  /**
   * Settings → Web and mobile access: the switch, pairing a device with a one-time code,
   * and the paired devices. Reads and writes through its own commands; every change is
   * saved and takes effect at once.
   */
  const QR_MARGIN = 4;

  let info = $state<WebAccessInfo | null>(null);
  /** What a change in flight is doing, shown in place of the status until it returns. */
  let pending = $state<'on' | 'off' | 'port' | null>(null);
  let problem = $state('');
  /** Something to know about a change that worked. */
  let notice = $state('');
  let portText = $state('');
  let copied = $state(false);
  let commandCopied = $state(false);
  let nowSecs = $state(Math.floor(Date.now() / 1000));
  /** What the "How will you connect?" area is doing, shown on its buttons until it returns. */
  let connecting = $state<'setup' | 'remove' | 'check' | null>(null);
  /** The device being renamed and the name typed so far. */
  let renaming = $state<{ id: string; name: string } | null>(null);

  const summary = $derived(info ? describeWebAccess(info) : null);
  const isOn = $derived(info?.status.state === 'on');
  const pairing = $derived(info?.pairing ?? null);
  const secondsLeft = $derived(pairing ? pairing.expiresAtSecs - nowSecs : 0);
  const privateAddress = $derived(info?.privateAddress ?? null);

  /** Counts the commands sent, so an answer is shown only if nothing was asked after it. */
  let asked = 0;

  /**
   * Run a command that answers with the new state; show its message when it is refused.
   * Commands can overlap (a refresh after an event, then a click): the state on screen is
   * always the answer to the one sent last, never an older answer that arrived late.
   */
  async function run(command: () => Promise<WebAccessInfo>): Promise<boolean> {
    problem = '';
    notice = '';
    const mine = ++asked;
    try {
      const answer = await command();
      if (mine === asked) {
        info = answer;
        portText = String(answer.port);
        notice = answer.notice ?? '';
      }
      return true;
    } catch (e) {
      if (mine === asked) problem = String(e);
      return false;
    }
  }

  onMount(() => {
    void run(getWebAccess);
    // A device that pairs, and a code that is used up, show here without asking on a timer.
    const listening = listenEvent(WEB_ACCESS_CHANGED_EVENT, () => void run(getWebAccess));
    return () => void listening.then((stop) => stop());
  });

  // The clock runs only while a code is on screen. A code that ran out is asked about once,
  // which takes it off the screen: the clock stops first, so a slow answer is not asked for
  // again every second while it is on its way.
  $effect(() => {
    if (!pairing) return;
    const timer = setInterval(() => {
      nowSecs = Math.floor(Date.now() / 1000);
      if (pairing.expiresAtSecs > nowSecs) return;
      clearInterval(timer);
      void run(getWebAccess);
    }, 1000);
    return () => clearInterval(timer);
  });

  async function change(kind: 'on' | 'off' | 'port', enabled: boolean, port?: number) {
    pending = kind;
    await run(() => setWebAccess(enabled, port));
    pending = null;
  }

  function applyPort() {
    if (!info || pending) return;
    const port = parsePort(portText);
    if (port === null) {
      problem = `Choose a port number from ${MIN_PORT} to ${MAX_PORT}.`;
      return;
    }
    if (port === info.port) {
      problem = '';
      return;
    }
    void change('port', info.enabled, port);
  }

  async function copyAddress(address: string) {
    await navigator.clipboard.writeText(address);
    copied = true;
    setTimeout(() => (copied = false), 1500);
  }

  async function copyCommand(command: string) {
    await navigator.clipboard.writeText(command);
    commandCopied = true;
    setTimeout(() => (commandCopied = false), 1500);
  }

  async function connect(kind: 'setup' | 'remove' | 'check', command: () => Promise<WebAccessInfo>) {
    connecting = kind;
    await run(command);
    connecting = null;
  }

  async function showCode() {
    nowSecs = Math.floor(Date.now() / 1000);
    await run(newPairingCode);
  }

  async function saveName() {
    if (!renaming) return;
    const { id, name } = renaming;
    if (await run(() => renameDevice(id, name))) renaming = null;
  }

  async function remove(device: PairedDevice) {
    const confirmed = await confirmDialog({
      title: 'Remove device?',
      message: `${quoteSubject(device.name, 'This device')} will be signed out of Iris at once.`,
      detail: 'To use it again, pair it with a new code.',
      confirmLabel: 'Remove',
      destructive: true,
    });
    if (confirmed) await run(() => removeDevices(device.id));
  }

  async function removeAll() {
    const confirmed = await confirmDialog({
      title: 'Remove all devices?',
      message: 'Every paired device will be signed out of Iris at once.',
      detail: 'To use one again, pair it with a new code.',
      confirmLabel: 'Remove all',
      destructive: true,
    });
    if (confirmed) await run(() => removeDevices(null));
  }
</script>

<SettingRow
  label="Web and mobile access"
  description="Use this Iris from the browser of a phone, tablet or another computer. It shows the same sessions and settings as this window, because it is the same Iris. Only devices you pair here can open it."
>
  <button
    type="button"
    role="switch"
    aria-checked={info?.enabled ?? false}
    aria-label="Web and mobile access"
    disabled={!info || pending !== null}
    class="px-3 py-1.5 text-xs disabled:opacity-60 {info?.enabled ? 'iris-control-active font-medium' : 'iris-control'}"
    onclick={() => info && change(info.enabled ? 'off' : 'on', !info.enabled)}
    data-web-access-switch
  >
    {info?.enabled ? 'On' : 'Off'}
  </button>
</SettingRow>

{#if info && summary}
  <div class="iris-card px-4 py-3.5" role="status" data-web-access-status={pending ? 'busy' : summary.tone}>
    {#if pending}
      <div class="text-[13px] font-medium iris-ink">
        {pending === 'on' ? 'Turning on…' : pending === 'off' ? 'Turning off…' : 'Changing the port…'}
      </div>
    {:else}
      <div class="flex items-center gap-2 text-[13px] font-medium iris-ink">
        <span
          class="inline-block h-2 w-2 shrink-0 rounded-full {summary.tone === 'on'
            ? 'bg-emerald-400'
            : summary.tone === 'error'
              ? 'bg-red-400'
              : 'bg-white/25'}"
          aria-hidden="true"
        ></span>
        {summary.headline}
      </div>
      {#if summary.detail}
        <p class="mt-1 text-xs leading-relaxed iris-muted">{summary.detail}</p>
      {/if}
    {/if}
  </div>
{/if}

{#if problem}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert" data-web-access-problem>{problem}</p>
{/if}
{#if notice}
  <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs" role="status" data-web-access-notice>{notice}</p>
{/if}

{#snippet addressLine(address: string)}
  <div class="mt-2 flex flex-wrap items-center gap-2">
    <code class="select-all rounded bg-white/5 px-2 py-1 font-mono text-xs iris-ink" data-web-access-address>
      {address}
    </code>
    <button type="button" class="iris-control px-2.5 py-1 text-[11px]" onclick={() => copyAddress(address)}>
      {copied ? 'Copied' : 'Copy address'}
    </button>
  </div>
{/snippet}

{#snippet checkAgain()}
  <button
    type="button"
    class="iris-control px-3 py-1.5 text-xs disabled:opacity-60"
    disabled={connecting !== null}
    onclick={() => connect('check', getWebAccess)}
    data-web-access-check
  >
    {connecting === 'check' ? 'Checking…' : 'Check again'}
  </button>
{/snippet}

{#snippet guideButton(label: string)}
  <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={() => openExternalUrl(info!.guideUrl)} data-web-access-guide>
    {label}
  </button>
{/snippet}

{#if info && isOn && !pending}
  <div class="iris-card px-4 py-3.5" data-web-access-connect={privateAddress?.state ?? 'checking'}>
    <div class="text-[13px] font-medium iris-ink">How will you connect?</div>

    {#if !privateAddress}
      <p class="mt-1 text-xs leading-relaxed iris-muted" role="status">Checking what this computer has…</p>
    {:else if privateAddress.state === 'ready'}
      <div class="mt-2.5">
        <div class="flex items-center gap-2 text-xs font-medium iris-ink">
          Private address
          <span class="iris-tint-ok rounded px-1.5 py-0.5 text-[10px] font-medium">In use</span>
        </div>
        <p class="mt-1 text-xs leading-relaxed iris-muted">
          Your own devices open Iris at this address, at home or away, and a phone can install Iris from it as an
          app. Each device needs the {info.provider} app, signed in to your account. Nobody else can open it.
          While it is in use, Iris answers only through this address and no longer on your home network.
        </p>
        {@render addressLine(privateAddress.address)}
        <div class="mt-2.5">
          <button
            type="button"
            class="iris-control px-3 py-1.5 text-xs disabled:opacity-60"
            disabled={connecting !== null}
            onclick={() => connect('remove', removePrivateAddress)}
            data-web-access-private-remove
          >
            {connecting === 'remove' ? 'Removing…' : 'Remove private address'}
          </button>
        </div>
      </div>
    {:else}
      {#if privateAddress.state !== 'missing'}
        <div class="mt-2.5">
          <div class="text-xs font-medium iris-ink">Private address (recommended)</div>
          {#if privateAddress.state === 'available'}
            <p class="mt-1 text-xs leading-relaxed iris-muted">
              {info.provider} is on this computer. One click gives Iris a private address that only your own devices
              can open, at home or away, and that a phone can install Iris from as an app.
            </p>
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              <button
                type="button"
                class="iris-control-active px-3 py-1.5 text-xs font-medium disabled:opacity-60"
                disabled={connecting !== null}
                onclick={() => connect('setup', setUpPrivateAddress)}
                data-web-access-private-setup
              >
                {connecting === 'setup' ? 'Setting up…' : 'Set up private address'}
              </button>
              {@render guideButton('Set it up yourself instead')}
            </div>
          {:else if privateAddress.state === 'needsAdmin'}
            <p class="mt-1 text-xs leading-relaxed iris-muted" data-web-access-needs-admin>
              {info.provider} lets only an administrator of this computer change what it shares, so Iris could not
              set the address up for you. Open a terminal as administrator, run this command once, then choose
              Check again.
            </p>
            <div class="mt-2 flex flex-wrap items-center gap-2">
              <code class="select-all rounded bg-white/5 px-2 py-1 font-mono text-xs iris-ink" data-web-access-admin-command>
                {privateAddress.command}
              </code>
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-[11px]"
                onclick={() => privateAddress.state === 'needsAdmin' && copyCommand(privateAddress.command)}
              >
                {commandCopied ? 'Copied' : 'Copy command'}
              </button>
            </div>
            <div class="mt-2.5">{@render checkAgain()}</div>
          {:else if privateAddress.state === 'signedOut'}
            <p class="mt-1 text-xs leading-relaxed iris-muted">
              {info.provider} is on this computer, but it is not signed in or not connected. Open {info.provider},
              sign in, then choose Check again.
            </p>
            <div class="mt-2.5">{@render checkAgain()}</div>
          {:else if privateAddress.state === 'notPermitted'}
            <p class="mt-1 text-xs leading-relaxed iris-muted">
              Your {info.provider} account does not hand out secure addresses yet. In {info.provider}'s settings on
              the web, under DNS, turn on MagicDNS and HTTPS Certificates, then choose Check again.
            </p>
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              <button
                type="button"
                class="iris-control px-3 py-1.5 text-xs"
                onclick={() => openExternalUrl(info!.providerSettingsUrl)}
              >
                Open {info.provider} settings
              </button>
              {@render checkAgain()}
            </div>
          {:else}
            <p class="mt-1 text-xs leading-relaxed iris-muted">
              Iris could not read {info.provider}'s answer (“{privateAddress.detail}”), so it cannot set the address
              up for you. You can set it up yourself with the guide.
            </p>
            <div class="mt-2.5 flex flex-wrap gap-1.5">
              {@render guideButton('Open the guide')}
              {@render checkAgain()}
            </div>
          {/if}
        </div>
      {/if}

      <div class="mt-3 {privateAddress.state === 'missing' ? '' : 'border-t border-white/10 pt-3'}">
        <div class="text-xs font-medium iris-ink">
          {privateAddress.state === 'missing' || info.privateOnly ? 'Home network' : 'Until then: home network'}
        </div>
        {#if info.privateOnly}
          <p class="mt-1 text-xs leading-relaxed iris-muted" data-web-access-home-closed>
            Iris does not answer here. It was set to answer only through your private address, so your home network,
            where the connection is not encrypted, stays closed until you choose it. Your devices reach Iris again
            once the private address works.
          </p>
          <div class="mt-2.5">
            <button
              type="button"
              class="iris-control px-3 py-1.5 text-xs disabled:opacity-60"
              disabled={connecting !== null}
              onclick={() => connect('remove', removePrivateAddress)}
              data-web-access-home-open
            >
              {connecting === 'remove' ? 'Opening…' : 'Use my home network instead'}
            </button>
          </div>
        {:else if info.homeAddress}
          <p class="mt-1 text-xs leading-relaxed iris-muted">
            Works in the browser of a phone or tablet on the same Wi-Fi as this computer. It cannot be installed as
            an app, and it does not work away from home. If your computer asks whether Iris may accept connections,
            allow it for private networks.
          </p>
          {@render addressLine(info.homeAddress)}
        {:else}
          <p class="mt-1 text-xs leading-relaxed iris-muted">
            This computer is not connected to a network right now, so no other device can reach it.
          </p>
        {/if}
        {#if privateAddress.state === 'missing'}
          <p class="mt-2.5 text-xs leading-relaxed iris-muted">
            For an address that also works away from home and lets a phone install Iris as an app, set up a private
            address. It takes a few minutes and a free {info.provider} account.
          </p>
          <div class="mt-2 flex flex-wrap gap-1.5">
            {@render guideButton('How to set up a private address')}
            {@render checkAgain()}
          </div>
        {/if}
      </div>
    {/if}
  </div>

  <div class="iris-card px-4 py-3.5" data-web-access-pairing>
    <div class="flex flex-wrap items-center justify-between gap-x-6 gap-y-3">
      <div class="min-w-[12rem] flex-1">
        <div class="text-[13px] font-medium iris-ink">Pair a device</div>
        <p class="mt-0.5 text-xs leading-relaxed iris-muted">
          {#if pairing}
            This code works once.
          {:else}
            Shows a one-time code for the phone, tablet or computer you want to use Iris on. You pair a device
            once; it stays signed in until you remove it.
          {/if}
        </p>
      </div>
      <button type="button" class="iris-control px-3 py-1.5 text-xs" onclick={showCode} data-web-access-new-code>
        {pairing ? 'Show a new code' : 'Pair a device'}
      </button>
    </div>

    {#if pairing}
      <div class="mt-3 flex flex-wrap items-center gap-x-6 gap-y-4 border-t border-white/10 pt-3.5">
        {#if pairing.qr}
          {@const size = pairing.qr.length + 2 * QR_MARGIN}
          <svg
            viewBox="0 0 {size} {size}"
            class="h-44 w-44 shrink-0 rounded-lg"
            role="img"
            aria-label="Pairing code to scan with the device's camera"
            shape-rendering="crispEdges"
            data-web-access-qr
          >
            <rect width={size} height={size} fill="#fff" />
            <path d={qrPath(pairing.qr, QR_MARGIN)} fill="#000" />
          </svg>
        {/if}
        <div class="min-w-[14rem] flex-1">
          <ol class="list-decimal space-y-1.5 pl-4 text-xs leading-relaxed iris-muted">
            {#if pairing.qr}
              <li>
                {privateAddress?.state === 'ready'
                  ? `Open the ${info.provider} app on the device and sign in to your account.`
                  : 'Connect the device to the same Wi-Fi or network as this computer.'}
              </li>
              <li>Point its camera at the code and open the link it shows.</li>
              <li>
                Or open <span class="font-mono iris-ink">{info.address}</span> in its browser and type these six
                digits:
              </li>
            {:else if info.privateOnly}
              <li>Choose how to connect above, then choose <span class="iris-ink">Show a new code</span>.</li>
            {:else}
              <li>Connect this computer to a network, then choose <span class="iris-ink">Show a new code</span>.</li>
            {/if}
          </ol>
          <div class="mt-2.5 select-all font-mono text-3xl font-semibold tracking-widest iris-ink" data-web-access-code>
            {spellCode(pairing.code)}
          </div>
          <p class="mt-1.5 text-[11px] iris-dim" data-web-access-code-life>
            Good for {formatCountdown(secondsLeft)} more.
          </p>
        </div>
      </div>
    {/if}
  </div>
{/if}

{#if info?.enabled}
  {@const startAtLogin = info.startAtLogin}
  <SettingRow
    label="Start Iris when I sign in to this computer"
    description="Iris then starts quietly in the tray, without opening its window, so your devices can reach it after the computer restarts."
  >
    <button
      type="button"
      role="switch"
      aria-checked={startAtLogin}
      aria-label="Start Iris when I sign in to this computer"
      disabled={pending !== null}
      class="px-3 py-1.5 text-xs disabled:opacity-60 {startAtLogin ? 'iris-control-active font-medium' : 'iris-control'}"
      onclick={() => run(() => setStartAtLogin(!startAtLogin))}
      data-web-access-start-at-login
    >
      {startAtLogin ? 'On' : 'Off'}
    </button>
  </SettingRow>
{/if}

{#if info}
  <div class="iris-card px-4 py-3.5" data-web-access-devices>
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="text-[13px] font-medium iris-ink">Paired devices</div>
      {#if info.devices.length > 0}
        <button type="button" class="iris-control px-2.5 py-1 text-[11px]" onclick={removeAll} data-web-access-remove-all>
          Remove all devices
        </button>
      {/if}
    </div>
    {#if info.devices.length === 0}
      <p class="mt-1 text-xs leading-relaxed iris-muted">
        {isOn
          ? 'No device is paired yet. Choose Pair a device above to add one.'
          : 'No device is paired yet. Turn this on to pair one.'}
      </p>
    {:else}
      <ul class="mt-2 divide-y divide-white/10">
        {#each info.devices as device (device.id)}
          <li class="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-2.5" data-web-access-device={device.id}>
            {#if renaming?.id === device.id}
              <input
                class="iris-input min-w-0 flex-1 px-2.5 py-1.5 text-xs"
                type="text"
                maxlength="60"
                aria-label="Device name"
                bind:value={renaming.name}
                onkeydown={(e) => {
                  if (e.key === 'Enter') void saveName();
                  if (e.key === 'Escape') {
                    e.stopPropagation();
                    renaming = null;
                  }
                }}
                {@attach (field) => field.select()}
              />
              <div class="flex shrink-0 gap-1.5">
                <button type="button" class="iris-control-active px-2.5 py-1 text-[11px] font-medium" onclick={saveName}>
                  Save
                </button>
                <button type="button" class="iris-control px-2.5 py-1 text-[11px]" onclick={() => (renaming = null)}>
                  Cancel
                </button>
              </div>
            {:else}
              <div class="min-w-0 flex-1">
                <div class="truncate text-[13px] iris-ink">{device.name}</div>
                <div class="text-[11px] iris-dim">{describeDevice(device, nowSecs)}</div>
              </div>
              <div class="flex shrink-0 gap-1.5">
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-[11px]"
                  onclick={() => (renaming = { id: device.id, name: device.name })}
                  aria-label="Rename {device.name}"
                >
                  Rename
                </button>
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-[11px]"
                  onclick={() => remove(device)}
                  aria-label="Remove {device.name}"
                >
                  Remove
                </button>
              </div>
            {/if}
          </li>
        {/each}
      </ul>
    {/if}
  </div>
{/if}

<!-- A setting for when something is in the way; nothing a person meets before turning this on. -->
{#if info?.enabled}
  <SettingRow
    label="Port"
    description="The number at the end of the home-network address. Change it only if Iris says the port is in use. Devices on your home network then open the new address and pair once more; a private address stays the same."
    controlId="settings-web-access-port"
  >
    <input
      id="settings-web-access-port"
      class="iris-input w-24 px-2.5 py-1.5 text-xs"
      type="text"
      inputmode="numeric"
      autocomplete="off"
      bind:value={portText}
      disabled={pending !== null}
      onblur={applyPort}
      onkeydown={(e) => e.key === 'Enter' && applyPort()}
    />
  </SettingRow>
{/if}

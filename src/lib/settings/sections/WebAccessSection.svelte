<script lang="ts">
  import { onMount } from 'svelte';
  import { confirmDialog, quoteSubject } from '../../confirmDialog.svelte';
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
    renameDevice,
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
  let portText = $state('');
  let copied = $state(false);
  let nowSecs = $state(Math.floor(Date.now() / 1000));
  /** The device being renamed and the name typed so far. */
  let renaming = $state<{ id: string; name: string } | null>(null);

  const summary = $derived(info ? describeWebAccess(info) : null);
  const isOn = $derived(info?.status.state === 'on');
  const pairing = $derived(info?.pairing ?? null);
  const secondsLeft = $derived(pairing ? pairing.expiresAtSecs - nowSecs : 0);

  /** Run a command that answers with the new state; show its message when it is refused. */
  async function run(command: () => Promise<WebAccessInfo>): Promise<boolean> {
    problem = '';
    try {
      info = await command();
      portText = String(info.port);
      return true;
    } catch (e) {
      problem = String(e);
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
  // which takes it off the screen.
  $effect(() => {
    if (!pairing) return;
    const timer = setInterval(() => {
      nowSecs = Math.floor(Date.now() / 1000);
      if (pairing.expiresAtSecs <= nowSecs) void run(getWebAccess);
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
      {#if isOn && info.address}
        {@const address = info.address}
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <code class="select-all rounded bg-white/5 px-2 py-1 font-mono text-xs iris-ink" data-web-access-address>
            {address}
          </code>
          <button type="button" class="iris-control px-2.5 py-1 text-[11px]" onclick={() => copyAddress(address)}>
            {copied ? 'Copied' : 'Copy address'}
          </button>
        </div>
      {/if}
    {/if}
  </div>
{/if}

{#if problem}
  <p class="iris-tint-err rounded-lg px-3 py-2 text-xs" role="alert" data-web-access-problem>{problem}</p>
{/if}

{#if info && isOn && !pending}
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
              <li>Connect the device to the same Wi-Fi or network as this computer.</li>
              <li>Point its camera at the code and open the link it shows.</li>
              <li>
                Or open <span class="font-mono iris-ink">{info.address}</span> in its browser and type these six
                digits:
              </li>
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

  <SettingRow
    label="Port"
    description="The number that ends the address. Change it only if Iris says the port is in use; paired devices then open the new address."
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

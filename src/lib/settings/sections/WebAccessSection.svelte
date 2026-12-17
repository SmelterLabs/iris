<script lang="ts">
  import { onMount } from 'svelte';
  import SettingRow from '../SettingRow.svelte';
  import {
    MAX_PORT,
    MIN_PORT,
    describeWebAccess,
    getWebAccess,
    parsePort,
    setWebAccess,
    type WebAccessInfo,
  } from '../webAccess';

  /**
   * Settings → Web and mobile access. Reads and writes through its own two commands; every
   * change is saved and takes effect at once.
   */
  let info = $state<WebAccessInfo | null>(null);
  /** What a change in flight is doing, shown in place of the status until it returns. */
  let pending = $state<'on' | 'off' | 'port' | null>(null);
  let problem = $state('');
  let portText = $state('');
  let copied = $state(false);

  const summary = $derived(info ? describeWebAccess(info) : null);

  onMount(async () => {
    try {
      info = await getWebAccess();
      portText = String(info.port);
    } catch (e) {
      problem = `Iris could not read this setting: ${String(e)}`;
    }
  });

  async function change(kind: 'on' | 'off' | 'port', enabled: boolean, port?: number) {
    pending = kind;
    problem = '';
    try {
      info = await setWebAccess(enabled, port);
      portText = String(info.port);
    } catch (e) {
      problem = String(e);
    }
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
</script>

<SettingRow
  label="Web and mobile access"
  description="Open this Iris in a web browser. The browser shows the same sessions and settings as this window, because it is the same Iris."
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

{#if summary}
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
      {#if summary.address}
        <div class="mt-2 flex flex-wrap items-center gap-2">
          <code class="select-all rounded bg-white/5 px-2 py-1 font-mono text-xs iris-ink" data-web-access-address>
            {summary.address}
          </code>
          <button
            type="button"
            class="iris-control px-2.5 py-1 text-[11px]"
            onclick={() => summary.address && copyAddress(summary.address)}
          >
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

{#if info}
  <SettingRow
    label="Port"
    description="The number that ends the address. Change it only if Iris says the port is in use."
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

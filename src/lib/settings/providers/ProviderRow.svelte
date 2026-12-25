<script lang="ts">
  import { onDestroy } from 'svelte';
  import LabIcon from '../../components/LabIcon.svelte';
  import { describeProvider } from '../../modelDisplay';
  import {
    cancelProviderLogin,
    openExternalUrl,
    pollProviderLogin,
    setProviderApiKey,
    startProviderLogin,
  } from '../../ipc';
  import type { DeviceLoginStart, DeviceLoginStatus } from '../../types';
  import {
    PROVIDER_STATE_LABELS,
    isLoginFinished,
    loginStatusMessage,
    type ProviderView,
  } from '../providerAuth';

  /** One provider: status line, and on demand the best sign-in action Iris can offer for it. */
  interface Props {
    view: ProviderView;
    agentId: string;
    hostName: string;
    /** Reload this host's list (after a sign-in, or when the user asks for a re-check). */
    onRecheck: () => Promise<void>;
  }

  let { view, agentId, hostName, onRecheck }: Props = $props();

  const brand = $derived(describeProvider(view.id, view.models));

  let expanded = $state(false);
  let rechecking = $state(false);
  let copied = $state<string | null>(null);

  // Device-code sign-in. Polls only while a sign-in started here is pending.
  let login = $state<DeviceLoginStart | null>(null);
  let loginStatus = $state<DeviceLoginStatus | null>(null);
  let loginBusy = $state(false);
  let loginError = $state<string | null>(null);
  let pollTimer: ReturnType<typeof setTimeout> | null = null;

  // API key. Held only until it is sent, then cleared.
  let apiKey = $state('');
  let keyBusy = $state(false);
  let keyError = $state<string | null>(null);
  let keyNote = $state<string | null>(null);
  let confirmingReplace = $state(false);

  const stateClass = $derived(
    view.state === 'signed_in'
      ? 'iris-tint-ok'
      : view.state === 'error'
        ? 'iris-tint-err'
        : view.state === 'expired'
          ? 'iris-tint-warn'
          : 'iris-pill iris-dim',
  );
  const actionLabel = $derived(
    view.isUserDefined
      ? 'Details'
      : view.state === 'signed_in'
        ? 'Re-authenticate'
        : view.state === 'signed_out' || view.state === 'unknown'
          ? 'Sign in'
          : 'Fix sign-in',
  );
  const loginPending = $derived(login !== null && (loginStatus?.status ?? 'pending') === 'pending');

  function messageOf(err: unknown): string {
    return err instanceof Error ? err.message : String(err);
  }

  function stopPolling() {
    if (pollTimer) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  }

  function schedulePoll(started: DeviceLoginStart) {
    stopPolling();
    pollTimer = setTimeout(() => void pollOnce(started), started.pollInterval * 1000);
  }

  async function pollOnce(started: DeviceLoginStart) {
    if (login?.sessionId !== started.sessionId) return;
    try {
      const status = await pollProviderLogin(agentId, view.id, started.sessionId);
      if (login?.sessionId !== started.sessionId) return;
      loginStatus = status;
      loginError = null;
      if (isLoginFinished(status.status)) {
        stopPolling();
        if (status.status === 'approved') await onRecheck();
        return;
      }
    } catch (err) {
      // The gateway may be briefly unreachable; say so and keep trying until the code expires.
      loginError = `Could not check the sign-in: ${messageOf(err)}`;
    }
    if (login?.sessionId === started.sessionId) schedulePoll(started);
  }

  async function handleStartLogin() {
    if (loginBusy) return;
    loginBusy = true;
    loginError = null;
    loginStatus = null;
    login = null;
    try {
      const started = await startProviderLogin(agentId, view.id);
      login = started;
      loginStatus = { status: 'pending', errorMessage: null, accountEmail: null };
      schedulePoll(started);
    } catch (err) {
      loginError = messageOf(err);
    } finally {
      loginBusy = false;
    }
  }

  async function handleCancelLogin() {
    const started = login;
    if (!started) return;
    stopPolling();
    login = null;
    loginStatus = { status: 'cancelled', errorMessage: null, accountEmail: null };
    try {
      await cancelProviderLogin(agentId, view.id, started.sessionId);
    } catch (err) {
      loginError = `The gateway did not confirm the cancellation: ${messageOf(err)}`;
    }
  }

  async function handleOpen(url: string) {
    try {
      await openExternalUrl(url);
    } catch (err) {
      loginError = `${messageOf(err)} Open the link shown below yourself.`;
    }
  }

  async function handleCopy(label: string, text: string) {
    try {
      await navigator.clipboard.writeText(text);
      copied = label;
      setTimeout(() => {
        if (copied === label) copied = null;
      }, 1500);
    } catch {
      copied = null;
    }
  }

  async function handleSaveKey() {
    if (keyBusy || !apiKey.trim()) return;
    if (view.state === 'signed_in' && !confirmingReplace) {
      confirmingReplace = true;
      return;
    }
    keyBusy = true;
    keyError = null;
    keyNote = null;
    confirmingReplace = false;
    const value = apiKey;
    apiKey = '';
    try {
      const envName = await setProviderApiKey(agentId, view.id, value);
      keyNote = `The gateway stored the key${envName ? ` as ${envName}` : ''}. Iris did not keep it.`;
      await onRecheck();
    } catch (err) {
      keyError = messageOf(err);
    } finally {
      keyBusy = false;
    }
  }

  async function handleRecheck() {
    if (rechecking) return;
    rechecking = true;
    try {
      await onRecheck();
    } finally {
      rechecking = false;
    }
  }

  onDestroy(() => {
    // A pending sign-in keeps running on the gateway and is picked up by the next refresh;
    // Iris just stops asking about it.
    stopPolling();
  });
</script>

<li class="iris-hairline-t px-4 py-2.5">
  <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-1.5">
        <LabIcon icon={brand.icon} label={brand.iconLabel} class="text-[13px] iris-ink" />
        <span class="truncate text-[13px] font-medium iris-ink">{view.name}</span>
        <span class="rounded-full px-1.5 py-0.5 text-[10px] {stateClass}">
          {PROVIDER_STATE_LABELS[view.state]}
        </span>
        {#if view.isCurrent}
          <span class="iris-pill px-1.5 py-0.5 text-[10px]" title="The gateway's default provider">default</span>
        {/if}
        {#if view.isUserDefined}
          <span class="iris-pill px-1.5 py-0.5 text-[10px] iris-dim">custom endpoint</span>
        {/if}
      </div>
      <div class="mt-0.5 flex flex-wrap gap-x-2 text-[11px] iris-muted">
        <span>{view.modelCount} {view.modelCount === 1 ? 'model' : 'models'}</span>
        {#if view.hint}
          <span class="select-text break-all iris-dim" title="Where the gateway found this sign-in">· {view.hint}</span>
        {/if}
        {#if view.expiry}
          <span class="iris-dim">· {view.expiry}</span>
        {/if}
      </div>
      {#if view.detail}
        <p class="mt-1 select-text text-[11px] leading-relaxed {view.state === 'error' ? 'iris-muted' : 'iris-dim'}">
          {view.detail}
        </p>
      {/if}
    </div>
    <button
      type="button"
      class="shrink-0 px-2.5 py-1 text-[11px] {expanded ? 'iris-control-active' : 'iris-control'}"
      aria-expanded={expanded}
      onclick={() => (expanded = !expanded)}
    >
      {actionLabel}
    </button>
  </div>

  {#if expanded}
    <div class="iris-card-subtle mt-2.5 space-y-3 px-3 py-3 text-xs">
      <p class="leading-relaxed iris-muted">{view.capabilityNote}</p>

      {#if view.canDeviceLogin}
        <div class="space-y-2">
          <div class="text-[11px] font-medium iris-ink">Sign in with a one-time code</div>
          {#if login && loginPending}
            <div class="flex flex-wrap items-center gap-2">
              <code class="iris-input select-all px-3 py-1.5 font-mono text-base tracking-widest iris-ink">
                {login.userCode}
              </code>
              <button type="button" class="iris-control px-2.5 py-1.5 text-[11px]" onclick={() => void handleCopy('code', login!.userCode)}>
                {copied === 'code' ? 'Copied' : 'Copy code'}
              </button>
              <button type="button" class="iris-btn-primary px-3 py-1.5 text-[11px]" onclick={() => void handleOpen(login!.verificationUrl)}>
                Open sign-in page
              </button>
              <button type="button" class="iris-control px-2.5 py-1.5 text-[11px]" onclick={() => void handleCancelLogin()}>
                Cancel
              </button>
            </div>
            <p class="select-text break-all text-[11px] iris-dim">
              Enter the code at {login.verificationUrl}. It is valid for about
              {Math.max(1, Math.round(login.expiresIn / 60))} minutes. The login is saved on
              {hostName}; Iris never receives the token.
            </p>
          {:else}
            <button
              type="button"
              class="iris-btn-primary px-3 py-1.5 text-[11px] disabled:opacity-50"
              disabled={loginBusy}
              onclick={() => void handleStartLogin()}
            >
              {loginBusy ? 'Asking the gateway for a code…' : 'Get a sign-in code'}
            </button>
          {/if}
          {#if loginStatus}
            <p
              class="rounded-lg px-3 py-2 text-[11px] {loginStatus.status === 'approved'
                ? 'iris-tint-ok'
                : loginStatus.status === 'pending'
                  ? 'iris-tint-accent'
                  : 'iris-tint-warn'}"
              role="status"
            >
              {loginStatusMessage(loginStatus)}
            </p>
          {/if}
          {#if loginError}
            <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-[11px]" role="alert">{loginError}</p>
          {/if}
        </div>
      {/if}

      {#if view.canSetApiKey}
        <div class="space-y-2">
          <label for="provider-key-{agentId}-{view.id}" class="block text-[11px] font-medium iris-ink">
            API key{view.keyEnv ? ` (${view.keyEnv})` : ''}
          </label>
          <div class="flex flex-wrap items-center gap-2">
            <input
              id="provider-key-{agentId}-{view.id}"
              type="password"
              autocomplete="off"
              spellcheck="false"
              placeholder="Paste the key"
              class="iris-input min-w-[14rem] flex-1 px-2.5 py-1.5 font-mono text-xs disabled:opacity-50"
              bind:value={apiKey}
              disabled={keyBusy}
              oninput={() => (confirmingReplace = false)}
              onkeydown={(e) => {
                if (e.key === 'Enter') void handleSaveKey();
              }}
            />
            <button
              type="button"
              class="px-3 py-1.5 text-[11px] disabled:opacity-50 {confirmingReplace ? 'iris-btn-danger' : 'iris-btn-primary'}"
              disabled={keyBusy || !apiKey.trim()}
              onclick={() => void handleSaveKey()}
            >
              {keyBusy ? 'Sending…' : confirmingReplace ? 'Replace stored key' : 'Send to gateway'}
            </button>
            {#if confirmingReplace}
              <button type="button" class="iris-control px-2.5 py-1.5 text-[11px]" onclick={() => (confirmingReplace = false)}>
                Keep current key
              </button>
            {/if}
          </div>
          {#if confirmingReplace}
            <p class="iris-tint-warn rounded-lg px-3 py-2 text-[11px]" role="alert">
              {view.name} is already signed in on {hostName}. Sending this key overwrites the one
              stored there, which cannot be undone from Iris.
            </p>
          {/if}
          <p class="text-[11px] leading-relaxed iris-dim">
            The key goes from this field to the gateway on {hostName}, which writes it to its
            Hermes environment file. Iris does not save it, and it cannot be read back here.
          </p>
          {#if keyNote}
            <p class="iris-tint-ok rounded-lg px-3 py-2 text-[11px]" role="status">{keyNote}</p>
          {/if}
          {#if keyError}
            <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-[11px]" role="alert">{keyError}</p>
          {/if}
        </div>
      {/if}

      {#if view.command}
        <div class="space-y-2">
          <div class="text-[11px] font-medium iris-ink">
            {view.canDeviceLogin || view.canSetApiKey ? 'Or run' : 'Run'} this in a terminal on {hostName}
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <code class="iris-input min-w-0 flex-1 select-all break-all px-2.5 max-md:basis-full max-md:[word-break:normal] max-md:[overflow-wrap:anywhere] py-1.5 font-mono text-[11px] iris-ink">
              {view.command}
            </code>
            <button type="button" class="iris-control px-2.5 py-1.5 text-[11px]" onclick={() => void handleCopy('command', view.command!)}>
              {copied === 'command' ? 'Copied' : 'Copy'}
            </button>
            <button
              type="button"
              class="iris-control px-2.5 py-1.5 text-[11px] disabled:opacity-50"
              disabled={rechecking}
              onclick={() => void handleRecheck()}
            >
              {rechecking ? 'Checking…' : 'Re-check'}
            </button>
          </div>
          <p class="text-[11px] leading-relaxed iris-dim">
            The command is interactive, so Iris cannot run it for you. Choose Re-check when it has
            finished.
          </p>
        </div>
      {/if}

      {#if view.docsUrl}
        <button type="button" class="iris-accent-ink text-[11px] underline" onclick={() => void handleOpen(view.docsUrl!)}>
          Provider documentation
        </button>
      {/if}
    </div>
  {/if}
</li>

<script lang="ts">
  import { onDestroy } from 'svelte';
  import { viewport } from '../../compactViewport.svelte';
  import { accountStatusText, isSignedOut } from '../../accountPool';
  import LabIcon from '../../components/LabIcon.svelte';
  import { describeProvider } from '../../modelDisplay';
  import {
    cancelProviderLogin,
    openExternalUrl,
    pollProviderLogin,
    setProviderApiKey,
    startProviderLogin,
  } from '../../ipc';
  import type {
    DeviceLoginStart,
    DeviceLoginStatus,
    ProviderAccountPool,
  } from '../../types';
  import { accountChoiceLabel, addAccountCommand } from '../providerAccounts';
  import {
    PROVIDER_STATE_LABELS,
    isLoginFinished,
    loginStatusMessage,
    type ProviderView,
  } from '../providerAuth';

  /**
   * One provider row with its optional pooled accounts directly beneath it, and on demand
   * its sign-in, API key, or terminal-command controls.
   */
  interface Props {
    view: ProviderView;
    agentId: string;
    gatewayName: string;
    profile: string | null;
    pool?: ProviderAccountPool | null;
    showAccounts?: boolean;
    outsidePool?: boolean;
    accountBusyKey?: string | null;
    /** Reload this gateway's provider and account lists after a sign-in or key update. */
    onRecheck: () => Promise<void>;
    onPromoteAccount?: (provider: string, credentialId: string) => Promise<void>;
    onResetCooldowns?: (provider: string) => Promise<void>;
    onRenameAccount?: (provider: string, credentialId: string, label: string) => Promise<boolean>;
    onReorderAccounts?: (provider: string, orderedIds: string[]) => Promise<void>;
  }

  let {
    view,
    agentId,
    gatewayName,
    profile,
    pool = null,
    showAccounts = false,
    outsidePool = false,
    accountBusyKey = null,
    onRecheck,
    onPromoteAccount,
    onResetCooldowns,
    onRenameAccount,
    onReorderAccounts,
  }: Props = $props();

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

  // Inline rename and drag-to-reorder for pooled accounts under this provider.
  let editingId = $state<string | null>(null);
  let editingLabel = $state('');
  let dragState = $state<{
    draggedId: string;
    previewIds: string[];
    initialIds: string[];
    listEl: HTMLElement;
  } | null>(null);

  const accounts = $derived(showAccounts && pool ? pool.accounts : []);
  const hasPoolIssues = $derived(Boolean(pool && pool.accounts.some((a) => a.status !== 'ready')));
  const hiddenPoolIssue = $derived(
    !showAccounts && pool ? (pool.accounts.find((a) => a.status !== 'ready') ?? null) : null,
  );
  const allHiddenSignedOut = $derived(
    Boolean(!showAccounts && pool && pool.accounts.length > 0 && pool.accounts.every((a) => isSignedOut(a))),
  );
  const orderedAccounts = $derived.by(() => {
    if (!dragState) return accounts;
    const byId = new Map(accounts.map((a) => [a.id, a]));
    return dragState.previewIds
      .map((id) => byId.get(id))
      .filter((a): a is ProviderAccountPool['accounts'][number] => Boolean(a));
  });

  const statusPillLabel = $derived(
    allHiddenSignedOut ? 'Signed out' : PROVIDER_STATE_LABELS[view.state],
  );

  const stateClass = $derived(
    allHiddenSignedOut
      ? 'iris-tint-warn'
      : view.state === 'signed_in'
        ? 'iris-tint-ok'
        : view.state === 'error'
          ? 'iris-tint-err'
          : view.state === 'expired'
            ? 'iris-tint-warn'
            : 'iris-pill iris-dim',
  );

  const actionLabel = $derived(
    view.state === 'signed_in'
      ? view.canSetApiKey && !view.canDeviceLogin && !showAccounts
        ? 'API key'
        : 'Sign in again'
      : view.state === 'signed_out' || view.state === 'unknown'
        ? view.canSetApiKey && !view.canDeviceLogin
          ? 'Add API key'
          : 'Sign in'
        : 'Fix sign-in',
  );

  const terminalHeading = $derived.by(() => {
    if (view.state === 'signed_in' && (showAccounts || view.canDeviceLogin)) {
      return `Add another account in a terminal on ${gatewayName}`;
    }
    return view.canDeviceLogin || view.canSetApiKey
      ? `Or run this in a terminal on ${gatewayName}`
      : `Run this in a terminal on ${gatewayName}`;
  });

  const terminalCommand = $derived.by(() => {
    if (view.state === 'signed_in' && (showAccounts || view.canDeviceLogin)) {
      if (view.command && /\bauth\s+add\b/.test(view.command)) return view.command;
      return addAccountCommand(pool?.provider ?? view.id, profile);
    }
    return view.command;
  });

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

  function startRename(accountId: string, currentLabel: string) {
    editingId = accountId;
    editingLabel = currentLabel;
  }

  function cancelRename() {
    editingId = null;
    editingLabel = '';
  }

  async function saveRename(accountId: string) {
    if (!pool || !onRenameAccount) return;
    const trimmed = editingLabel.trim();
    if (!trimmed) return;
    const ok = await onRenameAccount(pool.provider, accountId, trimmed);
    if (ok) cancelRename();
  }

  function moveAccount(accountId: string, step: -1 | 1) {
    if (!pool || !onReorderAccounts || accountBusyKey) return;
    const ids = accounts.map((a) => a.id);
    const from = ids.indexOf(accountId);
    const to = from + step;
    if (from < 0 || to < 0 || to >= ids.length) return;
    [ids[from], ids[to]] = [ids[to], ids[from]];
    void onReorderAccounts(pool.provider, ids);
  }

  function startPointerDrag(e: PointerEvent, accountId: string) {
    if (e.button !== 0 || accountBusyKey || editingId || !pool || !onReorderAccounts) return;
    const handle = e.currentTarget as HTMLElement | null;
    const listEl = handle?.closest('[data-account-pool-list]') as HTMLElement | null;
    if (!listEl) return;
    e.preventDefault();
    const ids = accounts.map((a) => a.id);
    dragState = {
      draggedId: accountId,
      previewIds: [...ids],
      initialIds: ids,
      listEl,
    };
  }

  function handleWindowPointerMove(e: PointerEvent) {
    if (!dragState) return;
    const rows = Array.from(dragState.listEl.querySelectorAll<HTMLElement>('[data-account-row-id]'));
    if (rows.length < 2) return;
    const current = [...dragState.previewIds];
    const fromIdx = current.indexOf(dragState.draggedId);
    if (fromIdx < 0) return;

    let targetIdx = rows.length - 1;
    for (let i = 0; i < rows.length; i++) {
      const rect = rows[i].getBoundingClientRect();
      if (e.clientY < rect.top + rect.height / 2) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx !== fromIdx) {
      current.splice(fromIdx, 1);
      current.splice(targetIdx, 0, dragState.draggedId);
      dragState = { ...dragState, previewIds: current };
    }
  }

  function handleWindowPointerUp() {
    if (!dragState || !pool || !onReorderAccounts) {
      dragState = null;
      return;
    }
    const { previewIds, initialIds } = dragState;
    dragState = null;
    if (previewIds.some((id, idx) => id !== initialIds[idx])) {
      void onReorderAccounts(pool.provider, previewIds);
    }
  }

  onDestroy(() => {
    stopPolling();
  });
</script>

<svelte:window
  onpointermove={handleWindowPointerMove}
  onpointerup={handleWindowPointerUp}
  onpointercancel={handleWindowPointerUp}
/>

<div data-provider-row={view.id}>
  <div class="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
    <div class="min-w-0 flex-1">
      <div class="flex flex-wrap items-center gap-1.5">
        <LabIcon icon={brand.icon} label={brand.iconLabel} class="text-scaled-[13px] iris-ink" />
        <span class="truncate text-scaled-[13px] font-medium iris-ink">{view.name}</span>
        {#if view.isCurrent}
          <span class="iris-pill px-1.5 py-0.5 text-scaled-[10px]" title="The gateway's default provider">Default</span>
        {/if}
      </div>
      {#if view.modelCount > 0 || view.hint || view.expiry || view.keyEnv || hiddenPoolIssue}
        <div class="mt-0.5 flex flex-wrap gap-x-2 text-xs iris-muted">
          {#if view.modelCount > 0}
            <span>{view.modelCount} {view.modelCount === 1 ? 'model' : 'models'}</span>
          {/if}
          {#if view.hint}
            <span class="select-text break-all iris-dim" title="Where the gateway found this sign-in">
              {view.modelCount > 0 ? '· ' : ''}{view.hint}
            </span>
          {:else if view.state === 'signed_in' && view.keyEnv && !showAccounts}
            <span class="iris-dim">{view.modelCount > 0 ? '· ' : ''}API key</span>
          {/if}
          {#if view.expiry}
            <span class="iris-dim">· {view.expiry}</span>
          {/if}
          {#if hiddenPoolIssue}
            <span class="iris-warn-ink" data-provider-pool-status>
              {view.modelCount > 0 || view.hint || view.expiry || (view.state === 'signed_in' && view.keyEnv) ? '· ' : ''}{accountStatusText(hiddenPoolIssue)}
            </span>
          {/if}
        </div>
      {/if}
      {#if view.detail}
        <p class="mt-1 select-text text-xs leading-relaxed {view.state === 'error' ? 'iris-muted' : 'iris-dim'}">
          {view.detail}
        </p>
      {/if}
    </div>
    <div class="flex min-w-0 max-w-full flex-wrap items-center gap-1.5">
      {#if view.state !== 'signed_out' || allHiddenSignedOut}
        <span class="rounded-full px-2 py-0.5 text-scaled-[11px] font-medium {stateClass}">
          {statusPillLabel}
        </span>
      {/if}
      {#if hasPoolIssues && pool && onResetCooldowns}
        <button
          type="button"
          class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
          disabled={accountBusyKey === `${agentId}:${pool.provider}:reset`}
          onclick={() => void onResetCooldowns(pool.provider)}
        >
          Try limited accounts again
        </button>
      {/if}
      <button
        type="button"
        class="shrink-0 px-2.5 py-1 text-xs {expanded ? 'iris-control-active' : 'iris-control'}"
        aria-expanded={expanded}
        onclick={() => (expanded = !expanded)}
      >
        {actionLabel}
      </button>
    </div>
  </div>

  {#if expanded}
    <div class="iris-hairline-t px-4 py-3">
      <div class="iris-card-subtle space-y-3 px-3.5 py-3 text-xs">
        <p class="leading-relaxed iris-muted">{view.capabilityNote}</p>

        {#if view.canDeviceLogin}
          <div class="space-y-2">
            <div class="text-xs font-medium iris-ink">
              {view.state === 'signed_in' ? 'Update sign-in with a one-time code' : 'Sign in with a one-time code'}
            </div>
            {#if view.state === 'signed_in'}
              <p class="text-xs iris-dim">
                Re-authenticates this gateway's sign-in. To add a second account to the pool, use the terminal command below.
              </p>
            {/if}
            {#if login && loginPending}
              <div class="flex flex-wrap items-center gap-2">
                <code class="iris-input select-all px-3 py-1.5 font-mono text-base tracking-widest iris-ink">
                  {login.userCode}
                </code>
                <button type="button" class="iris-control px-2.5 py-1.5 text-xs" onclick={() => void handleCopy('code', login!.userCode)}>
                  {copied === 'code' ? 'Copied' : 'Copy code'}
                </button>
                <button type="button" class="iris-btn-primary px-3 py-1.5 text-xs" onclick={() => void handleOpen(login!.verificationUrl)}>
                  Open sign-in page
                </button>
                <button type="button" class="iris-control px-2.5 py-1.5 text-xs" onclick={() => void handleCancelLogin()}>
                  Cancel
                </button>
              </div>
              <p class="select-text break-all text-xs iris-dim">
                Enter the code at {login.verificationUrl}. Valid for about
                {Math.max(1, Math.round(login.expiresIn / 60))} minutes. Saved on {gatewayName}; Iris never receives the token.
              </p>
            {:else}
              <button
                type="button"
                class="iris-btn-primary px-3 py-1.5 text-xs disabled:opacity-50"
                disabled={loginBusy}
                onclick={() => void handleStartLogin()}
              >
                {loginBusy ? 'Asking the gateway for a code…' : 'Get a sign-in code'}
              </button>
            {/if}
            {#if loginStatus}
              <p
                class="rounded-lg px-3 py-2 text-xs {loginStatus.status === 'approved'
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
              <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{loginError}</p>
            {/if}
          </div>
        {/if}

        {#if view.canSetApiKey}
          <div class="space-y-2">
            <label for="provider-key-{agentId}-{view.id}" class="block text-xs font-medium iris-ink">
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
                class="px-3 py-1.5 text-xs disabled:opacity-50 {confirmingReplace ? 'iris-btn-danger' : 'iris-btn-primary'}"
                disabled={keyBusy || !apiKey.trim()}
                onclick={() => void handleSaveKey()}
              >
                {keyBusy ? 'Sending…' : confirmingReplace ? 'Replace stored key' : 'Send to gateway'}
              </button>
              {#if confirmingReplace}
                <button type="button" class="iris-control px-2.5 py-1.5 text-xs" onclick={() => (confirmingReplace = false)}>
                  Keep current key
                </button>
              {/if}
            </div>
            {#if confirmingReplace}
              <p class="iris-tint-warn rounded-lg px-3 py-2 text-xs" role="alert">
                {view.name} is already signed in on {gatewayName}. Sending this key overwrites the one stored there.
              </p>
            {/if}
            <p class="text-xs leading-relaxed iris-dim">
              Sent directly to {gatewayName}, which writes it to its Hermes environment file. Iris never keeps it.
            </p>
            {#if keyNote}
              <p class="iris-tint-ok rounded-lg px-3 py-2 text-xs" role="status">{keyNote}</p>
            {/if}
            {#if keyError}
              <p class="iris-tint-err select-text rounded-lg px-3 py-2 text-xs" role="alert">{keyError}</p>
            {/if}
          </div>
        {/if}

        {#if terminalCommand}
          <div class="space-y-2">
            <div class="text-xs font-medium iris-ink">{terminalHeading}</div>
            <div class="flex flex-wrap items-center gap-2">
              <code class="iris-input min-w-0 flex-1 select-all break-all px-2.5 py-1.5 font-mono text-xs iris-ink max-md:basis-full max-md:[word-break:normal] max-md:[overflow-wrap:anywhere]">
                {terminalCommand}
              </code>
              <button type="button" class="iris-control px-2.5 py-1.5 text-xs" onclick={() => void handleCopy('command', terminalCommand!)}>
                {copied === 'command' ? 'Copied' : 'Copy'}
              </button>
              <button
                type="button"
                class="iris-control px-2.5 py-1.5 text-xs disabled:opacity-50"
                disabled={rechecking}
                onclick={() => void handleRecheck()}
              >
                {rechecking ? 'Checking…' : 'Re-check'}
              </button>
            </div>
          </div>
        {/if}

        {#if view.docsUrl}
          <button type="button" class="iris-accent-ink text-xs underline" onclick={() => void handleOpen(view.docsUrl!)}>
            Provider documentation
          </button>
        {/if}
      </div>
    </div>
  {/if}

  {#if outsidePool}
    <div class="iris-hairline-t py-2.5 pl-9 pr-4 text-xs iris-muted max-md:pl-4" data-account-outside-pool={view.id}>
      Signed in on the gateway itself; rename or switch accounts there.
    </div>
  {/if}

  {#if pool && orderedAccounts.length > 0}
    <div class="iris-hairline-t divide-y divide-[var(--glass-hairline)]" data-account-pool-list>
      {#each orderedAccounts as account, index (account.id)}
        {@const rowKey = `${agentId}:${pool.provider}:${account.id}`}
        {@const isBusy =
          accountBusyKey === rowKey ||
          accountBusyKey === `${rowKey}:rename` ||
          accountBusyKey === `${agentId}:${pool.provider}:order`}
        {@const isEditing = editingId === account.id}
        {@const isDraggingThis = dragState?.draggedId === account.id}
        <div
          data-account-row-id={account.id}
          role="listitem"
          class="flex items-center justify-between gap-2.5 py-2.5 pl-8 pr-4 text-xs transition-all max-md:flex-wrap max-md:pl-4 {isDraggingThis
            ? 'opacity-80 ring-1 ring-indigo-400/80'
            : ''}"
        >
          {#if viewport.compact && orderedAccounts.length > 1}
            <div class="flex shrink-0 items-center gap-1">
              {#each [{ step: -1 as const, label: 'Move up', sign: '↑' }, { step: 1 as const, label: 'Move down', sign: '↓' }] as move (move.step)}
                <button
                  type="button"
                  class="iris-control px-2 py-1 text-xs disabled:opacity-40"
                  aria-label="{move.label}: {account.label}"
                  disabled={isEditing || Boolean(accountBusyKey) || (move.step === -1 ? index === 0 : index === orderedAccounts.length - 1)}
                  onclick={() => moveAccount(account.id, move.step)}
                >
                  {move.sign}
                </button>
              {/each}
            </div>
          {:else if orderedAccounts.length > 1}
            <button
              type="button"
              class="cursor-grab touch-none select-none rounded px-1 py-1 text-sm leading-none iris-muted hover:iris-text active:cursor-grabbing disabled:opacity-40"
              title="Drag to reorder, or use Up and Down arrow keys"
              aria-label="Reorder {account.label}"
              disabled={isEditing || Boolean(accountBusyKey)}
              onpointerdown={(e) => startPointerDrag(e, account.id)}
              onkeydown={(e) => {
                if (e.key === 'ArrowUp') {
                  e.preventDefault();
                  moveAccount(account.id, -1);
                } else if (e.key === 'ArrowDown') {
                  e.preventDefault();
                  moveAccount(account.id, 1);
                }
              }}
            >
              ⋮⋮
            </button>
          {/if}

          <div class="min-w-0 flex-1">
            {#if isEditing}
              <input
                type="text"
                class="iris-input w-full max-w-xs px-2.5 py-1 text-xs"
                bind:value={editingLabel}
                disabled={isBusy}
                aria-label="Account name"
                onkeydown={(e) => {
                  if (e.key === 'Enter') {
                    e.preventDefault();
                    void saveRename(account.id);
                  } else if (e.key === 'Escape') {
                    e.preventDefault();
                    e.stopPropagation();
                    cancelRename();
                  }
                }}
              />
            {:else}
              <div class="truncate text-scaled-[13px] font-medium iris-ink max-md:whitespace-normal max-md:[overflow-wrap:anywhere]">
                {account.label}
              </div>
            {/if}
            <div class="mt-0.5 text-xs iris-muted">
              {accountChoiceLabel(index)}
              {#if account.status !== 'ready'}
                · <span class="iris-warn-ink">{accountStatusText(account)}</span>
              {/if}
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-1.5 max-md:w-full max-md:justify-end">
            {#if isEditing}
              <button
                type="button"
                class="iris-btn-primary px-2.5 py-1 text-xs disabled:opacity-50"
                disabled={isBusy || !editingLabel.trim()}
                onclick={() => void saveRename(account.id)}
              >
                {isBusy ? 'Saving…' : 'Save'}
              </button>
              <button
                type="button"
                class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                disabled={isBusy}
                onclick={cancelRename}
              >
                Cancel
              </button>
            {:else}
              {#if onRenameAccount}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={Boolean(accountBusyKey)}
                  onclick={() => startRename(account.id, account.label)}
                >
                  Rename
                </button>
              {/if}
              {#if account.active && !isSignedOut(account)}
                <span class="iris-tint-ok rounded-full px-2.5 py-0.5 text-scaled-[11px] font-medium">
                  In use
                </span>
              {:else if onPromoteAccount}
                <button
                  type="button"
                  class="iris-control px-2.5 py-1 text-xs disabled:opacity-50"
                  disabled={Boolean(accountBusyKey) || isSignedOut(account)}
                  onclick={() => void onPromoteAccount(pool.provider, account.id)}
                >
                  {isBusy ? 'Switching…' : 'Use now'}
                </button>
              {/if}
            {/if}
          </div>
        </div>
      {/each}
    </div>
  {/if}
</div>

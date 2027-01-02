<script lang="ts">
  import { onDestroy, onMount, tick } from 'svelte';
  import {
    getAccountPool,
    resetAccountPoolCooldowns,
    setAccountPoolPriority,
  } from '../ipc';
  import { viewport } from '../compactViewport.svelte';
  import { clampPopupPosition, portal } from '../menuKeys';
  import { accountStatusText, isSignedOut } from '../accountPool';
  import { describeProvider } from '../modelDisplay';
  import type { AccountPoolSnapshot, ProviderAccountPool } from '../types';
  import LabIcon from './LabIcon.svelte';

  interface Props {
    agentId?: string | null;
    onReconnected?: () => void;
  }

  let { agentId = null, onReconnected }: Props = $props();

  let open = $state(false);
  let loading = $state(false);
  let switchingId = $state<string | null>(null);
  let resettingProvider = $state<string | null>(null);
  let snapshot = $state<AccountPoolSnapshot | null>(null);
  let error = $state<string | null>(null);
  let lastLoadFailed = $state(false);
  let pollTimer: ReturnType<typeof setInterval> | null = null;
  let lastCheckedAt = 0;
  let rootEl = $state<HTMLDivElement | null>(null);
  let menuEl = $state<HTMLDivElement | null>(null);
  let menuPos = $state<{ x: number; y: number }>({ x: 0, y: 0 });

  const multiAccountProviders = $derived(
    (snapshot?.providers ?? []).filter((p) => p.accounts.length > 1),
  );

  // The pill itself always reads "Accounts": a host can pool accounts for
  // several providers, so naming one of them there would misrepresent the rest.
  // The account each provider is using goes in the tooltip instead.
  const pillTooltip = $derived.by(() => {
    const lines = multiAccountProviders.flatMap((group) => {
      const active = group.accounts.find((a) => a.active) ?? group.accounts[0];
      return active ? [`${group.name}: ${active.label}`] : [];
    });
    return ['Switch accounts', ...lines].join('\n');
  });

  async function refresh(silent = false) {
    if (!silent) loading = true;
    error = null;
    lastCheckedAt = Date.now();
    try {
      snapshot = await getAccountPool(agentId);
      lastLoadFailed = false;
    } catch (err) {
      lastLoadFailed = true;
      if (!silent) {
        error = err instanceof Error ? err.message : String(err);
      }
    } finally {
      loading = false;
    }
  }

  function applyUpdatedProvider(updated: ProviderAccountPool) {
    if (!snapshot) return;
    snapshot = {
      ...snapshot,
      providers: snapshot.providers.map((p) =>
        p.provider === updated.provider ? updated : p,
      ),
    };
  }

  async function handleSelectAccount(provider: string, credentialId: string) {
    if (switchingId) return;
    switchingId = `${provider}:${credentialId}`;
    error = null;
    try {
      const updated = await setAccountPoolPriority(provider, credentialId, snapshot?.agentId ?? agentId);
      applyUpdatedProvider(updated);
      onReconnected?.();
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      switchingId = null;
    }
  }

  async function handleResetCooldowns(provider: string) {
    if (resettingProvider) return;
    resettingProvider = provider;
    error = null;
    try {
      const updated = await resetAccountPoolCooldowns(provider, snapshot?.agentId ?? agentId);
      applyUpdatedProvider(updated);
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    } finally {
      resettingProvider = null;
    }
  }

  async function positionMenu() {
    await tick();
    const anchor = rootEl?.getBoundingClientRect();
    if (!anchor) return;
    const width = menuEl?.offsetWidth || 320;
    const height = menuEl?.offsetHeight || 260;
    menuPos = clampPopupPosition(
      { x: anchor.right - width, y: anchor.bottom + 6 },
      { width, height },
      { width: window.innerWidth, height: window.innerHeight },
      8,
    );
  }

  function toggleMenu() {
    open = !open;
    if (open) {
      void positionMenu();
      void refresh(false).then(() => positionMenu());
    }
  }

  function handleWindowClick(e: MouseEvent) {
    if (!open) return;
    if (
      e.target instanceof Node &&
      !rootEl?.contains(e.target) &&
      !menuEl?.contains(e.target)
    ) {
      open = false;
    }
  }

  function handleKeydown(e: KeyboardEvent) {
    if (open && e.key === 'Escape') {
      open = false;
    }
  }

  function handleVisibilityChange() {
    if (typeof document !== 'undefined' && document.hidden) return;
    if (Date.now() - lastCheckedAt >= 60_000) {
      void refresh(true);
    }
  }

  $effect(() => {
    void agentId;
    void refresh(true);
  });

  $effect(() => {
    const shouldPoll = multiAccountProviders.length > 0 || open || lastLoadFailed;
    if (!shouldPoll) {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
      return;
    }
    pollTimer = setInterval(() => {
      if (typeof document !== 'undefined' && document.hidden) return;
      void refresh(true);
    }, 60_000);
    return () => {
      if (pollTimer) {
        clearInterval(pollTimer);
        pollTimer = null;
      }
    };
  });

  onMount(() => {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', handleVisibilityChange);
    }
  });

  onDestroy(() => {
    if (pollTimer) clearInterval(pollTimer);
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    }
  });
</script>

<svelte:window onclick={handleWindowClick} onkeydown={handleKeydown} />

{#if multiAccountProviders.length > 0 || open}
  <div class="relative shrink-0" bind:this={rootEl}>
    <button
      type="button"
      class="iris-pill inline-flex h-6 items-center gap-1.5 px-2.5 text-scaled-[11px] iris-tap compact:h-9"
      aria-haspopup="menu"
      aria-expanded={open}
      title={pillTooltip}
      onclick={toggleMenu}
    >
      <span class="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-400"></span>
      <span>Accounts</span>
      <span class="iris-muted text-scaled-[9px]">▾</span>
    </button>

    {#if open}
      <div
        use:portal
        bind:this={menuEl}
        class="iris-float fixed z-[60] w-80 max-w-[calc(100vw-16px)] p-3"
        data-accounts-menu
        style="left: {menuPos.x}px; top: {menuPos.y}px;"
        role="menu"
        aria-label="Switch accounts"
      >
        <div class="flex items-center justify-between gap-2 pb-2">
          <div>
            <div class="text-xs font-semibold iris-ink">Accounts</div>
            <div class="text-scaled-[11px] iris-muted">
              {snapshot?.hostName ? `${snapshot.hostName} · ` : ''}{viewport.touch ? 'Tap' : 'Click'} an account to use it first
            </div>
          </div>
          <button
            type="button"
            class="iris-control px-2 py-1 text-scaled-[11px] disabled:opacity-50"
            disabled={loading}
            onclick={() => refresh(false)}
          >
            {loading ? '…' : 'Refresh'}
          </button>
        </div>

        {#if error}
          <p class="iris-tint-err mb-2 rounded-lg px-2.5 py-1.5 text-scaled-[11px]" role="alert">{error}</p>
        {/if}

        {#if snapshot && !snapshot.bridgeAvailable}
          <p class="iris-card-subtle rounded-lg px-2.5 py-2 text-scaled-[11px] iris-muted">
            Update <code class="font-mono">iris-gateway-bridge</code> on this host to switch Hermes pooled accounts here.
          </p>
        {:else if multiAccountProviders.length === 0}
          <p class="iris-card-subtle rounded-lg px-2.5 py-2 text-scaled-[11px] iris-muted">
            No providers with multiple accounts on this host. Add accounts with <code class="font-mono">hermes auth add</code>.
          </p>
        {:else}
          <div class="space-y-3">
            {#each multiAccountProviders as group (group.provider)}
              {@const lab = describeProvider(group.provider).icon}
              {@const hasIssues = group.accounts.some((a) => a.status !== 'ready')}
              <div class="space-y-1">
                <div class="flex items-center justify-between gap-2 px-1">
                  <div class="flex items-center gap-1.5 text-scaled-[11px] font-medium iris-muted">
                    {#if lab}
                      <LabIcon icon={lab} />
                    {/if}
                    <span>{group.name}</span>
                  </div>
                  {#if hasIssues}
                    <button
                      type="button"
                      class="text-scaled-[10px] iris-muted underline-offset-2 hover:underline disabled:opacity-50"
                      disabled={resettingProvider === group.provider}
                      onclick={() => handleResetCooldowns(group.provider)}
                    >
                      {resettingProvider === group.provider ? 'Resetting…' : 'Try limited accounts again'}
                    </button>
                  {/if}
                </div>

                <div class="space-y-1">
                  {#each group.accounts as account (account.id)}
                    {@const busy = switchingId === `${group.provider}:${account.id}`}
                    <button
                      type="button"
                      role="menuitemradio"
                      aria-checked={account.active}
                      class="flex w-full items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition-colors {account.active
                        ? 'iris-tint-accent font-medium iris-ink'
                        : 'iris-menu-item iris-text'}"
                      disabled={Boolean(switchingId) || isSignedOut(account)}
                      onclick={() => handleSelectAccount(group.provider, account.id)}
                    >
                      <span class="min-w-0 flex-1 truncate compact:min-w-24 compact:whitespace-normal compact:text-left">{account.label}</span>
                      <span class="flex shrink-0 items-center compact:min-w-0 compact:shrink compact:text-left gap-1.5 text-scaled-[10px]">
                        {#if account.status !== 'ready'}
                          <span class="iris-tint-warn rounded px-1.5 py-0.5">
                            {accountStatusText(account)}
                          </span>
                        {/if}
                        {#if busy}
                          <span class="iris-muted">Switching…</span>
                        {:else if account.active && !isSignedOut(account)}
                          <span class="rounded bg-emerald-500/20 px-1.5 py-0.5 text-emerald-300">Active</span>
                        {/if}
                      </span>
                    </button>
                  {/each}
                </div>
              </div>
            {/each}
          </div>
        {/if}
      </div>
    {/if}
  </div>
{/if}

<script lang="ts">
  import { formatUsageTime, usageTone, wholePercent, type ProviderUsageSummary } from '../accountUsage';

  /** Every account of a provider with each of its limits. */
  let { item }: { item: ProviderUsageSummary } = $props();
</script>

{#each item.accounts as account (account.id)}
  {@const several = item.accounts.length > 1}
  <section class="usage-account" data-usage-account aria-label={account.label || item.name}>
    {#if several || account.label}
      <div class="flex items-center gap-2">
        <h3 class="min-w-0 font-medium iris-ink [overflow-wrap:anywhere]">{account.label || 'Account'}</h3>
        {#if several && account.id === item.inUseId}
          <span class="iris-pill px-1.5 py-px text-scaled-[10px] iris-muted">In use</span>
        {/if}
      </div>
    {/if}
    {#if account.state === 'limited'}
      <p class="iris-status-tone-danger">
        Limit reached{account.resetsAt ? `, resets ${formatUsageTime(account.resetsAt)}` : ''}
      </p>
    {:else if account.state === 'unavailable'}
      <p class="iris-status-tone-warn">Sign-in needed</p>
    {/if}
    {#each account.windows as window (window.label)}
      {@const percent = wholePercent(window.usedPercent)}
      {@const tone = usageTone(window.usedPercent)}
      <div class="usage-window">
        <div class="flex justify-between gap-2">
          <span>{window.label}</span>
          <span class="font-mono" class:iris-status-tone-warn={tone === 'warn'} class:iris-status-tone-danger={tone === 'danger'}>{percent}%</span>
        </div>
        <div
          class="usage-bar"
          role="meter"
          aria-label={`${account.label || item.name}, ${window.label}`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div class="usage-fill" class:warn={tone === 'warn'} class:danger={tone === 'danger'} style:width={`${percent}%`}></div>
        </div>
        {#if window.resetsAt}<p class="iris-dim">Resets {formatUsageTime(window.resetsAt)}</p>{/if}
      </div>
    {:else}
      {#if account.state !== 'limited' && account.state !== 'unavailable'}
        <p class="iris-dim">No figures yet. Some subscriptions report them only with a reply.</p>
      {/if}
    {/each}
    {#if account.earlier}<p class="iris-dim">As of {formatUsageTime(account.readAtMs)}</p>{/if}
  </section>
{/each}

<style>
  .usage-account { display: grid; gap: 0.35rem; padding: 0.5rem 0; }
  .usage-account + .usage-account { border-top: 1px solid var(--glass-hairline); }
  .usage-window { display: grid; gap: 0.2rem; }
  .usage-bar { height: 0.35rem; border-radius: 999px; background: var(--accent-soft); overflow: hidden; }
  .usage-fill { height: 100%; border-radius: inherit; background: var(--accent); }
  .usage-fill.warn { background: var(--warn); }
  .usage-fill.danger { background: var(--err); }
</style>

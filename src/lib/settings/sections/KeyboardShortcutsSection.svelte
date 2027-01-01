<script lang="ts">
  import { buildShortcutGroups, detectPlatform } from '../../shortcuts';
  import SettingGroup from '../SettingGroup.svelte';

  /**
   * Read-only reference of every keyboard shortcut. The rows come from the same registry
   * the keydown handlers dispatch on, so this list is always what the app actually does.
   */
  const platform = detectPlatform();

  let query = $state('');

  const groups = $derived(buildShortcutGroups(query, platform));
  const matchCount = $derived(groups.reduce((n, g) => n + g.rows.length, 0));
</script>

<div class="flex flex-wrap items-center gap-x-4 gap-y-2">
  <input
    bind:value={query}
    type="search"
    placeholder="Search shortcuts…"
    aria-label="Search shortcuts"
    class="iris-input min-w-[12rem] flex-1 px-3 py-1.5 text-xs"
  />
  <span class="text-xs iris-dim" aria-live="polite">
    {matchCount} shortcut{matchCount === 1 ? '' : 's'}
  </span>
</div>

{#if groups.length === 0}
  <SettingGroup label="Shortcuts">
    <p class="px-4 py-6 text-center text-xs iris-dim">
      No shortcut matches “{query.trim()}”.
    </p>
  </SettingGroup>
{/if}

{#each groups as group (group.area)}
  <SettingGroup title={group.area}>
    <dl class="divide-y divide-[var(--glass-hairline)]">
      {#each group.rows as row (row.id)}
        <div
          data-shortcut-id={row.id}
          class="flex items-center justify-between gap-4 px-4 py-2.5"
        >
          <dt class="min-w-0 text-scaled-[13px] iris-text">
            {row.description}
            {#if row.when}
              <span class="text-xs iris-dim">· {row.when}</span>
            {/if}
          </dt>
          <dd class="flex shrink-0 items-center gap-1.5" aria-label={row.label}>
            {#each row.keys as chord, c}
              {#if c > 0}<span class="text-xs iris-dim">or</span>{/if}
              <span class="inline-flex items-center gap-0.5">
                {#each chord as cap, k}
                  {#if k > 0}<span class="text-xs iris-dim">+</span>{/if}
                  <kbd class="iris-control px-2 py-0.5 font-mono text-scaled-[11px]">{cap}</kbd>
                {/each}
              </span>
            {/each}
          </dd>
        </div>
      {/each}
    </dl>
  </SettingGroup>
{/each}

<p class="px-1 text-xs leading-relaxed iris-dim">
  Shortcuts cannot be changed yet.
</p>

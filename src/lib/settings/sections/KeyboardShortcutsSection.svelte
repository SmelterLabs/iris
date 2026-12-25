<script lang="ts">
  import { buildShortcutGroups, detectPlatform } from '../../shortcuts';

  /**
   * Read-only reference of every keyboard shortcut. The rows come from the same registry
   * the keydown handlers dispatch on, so this list is always what the app actually does.
   */
  const platform = detectPlatform();

  let query = $state('');

  const groups = $derived(buildShortcutGroups(query, platform));
  const matchCount = $derived(groups.reduce((n, g) => n + g.rows.length, 0));
</script>

<div class="iris-card flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
  <input
    bind:value={query}
    type="search"
    placeholder="Search shortcuts…"
    aria-label="Search shortcuts"
    class="iris-input min-w-[12rem] flex-1 px-2.5 py-1.5 text-xs"
  />
  <span class="text-[11px] iris-dim" aria-live="polite">
    {matchCount} shortcut{matchCount === 1 ? '' : 's'}
  </span>
</div>

{#if groups.length === 0}
  <p class="iris-card px-4 py-6 text-center text-xs iris-dim">
    No shortcut matches “{query.trim()}”.
  </p>
{/if}

{#each groups as group (group.area)}
  <section class="iris-card px-4 py-3" aria-label={group.area}>
    <h2 class="mb-1.5 text-[11px] font-semibold uppercase tracking-wider iris-dim">
      {group.area}
    </h2>
    <dl>
      {#each group.rows as row, i (row.id)}
        <div
          data-shortcut-id={row.id}
          class="flex items-center justify-between gap-4 py-1.5 {i > 0 ? 'iris-hairline-t' : ''}"
        >
          <dt class="min-w-0 text-xs iris-text">
            {row.description}
            {#if row.when}
              <span class="iris-dim">· {row.when}</span>
            {/if}
          </dt>
          <dd class="flex shrink-0 items-center gap-1.5" aria-label={row.label}>
            {#each row.keys as chord, c}
              {#if c > 0}<span class="text-[10px] iris-dim">or</span>{/if}
              <span class="inline-flex items-center gap-0.5">
                {#each chord as cap, k}
                  {#if k > 0}<span class="text-[10px] iris-dim">+</span>{/if}
                  <kbd class="iris-control px-1.5 py-0.5 font-mono text-[10.5px]">{cap}</kbd>
                {/each}
              </span>
            {/each}
          </dd>
        </div>
      {/each}
    </dl>
  </section>
{/each}

<p class="px-1 text-[11px] leading-relaxed iris-dim">
  Shortcuts cannot be changed yet.
</p>

<script lang="ts">
  import { checkUsageSource } from '../ipc';
  import SettingRow from './SettingRow.svelte';

  /** The address of a usage source. It is read once before it is saved. */
  let { value, onChange }: { value: string; onChange: (value: string) => unknown } = $props();

  const id = $props.id();
  // svelte-ignore state_referenced_locally
  let draft = $state(value);
  let checking = $state(false);
  let result = $state<{ ok: boolean; text: string } | null>(null);
  const changed = $derived(draft.trim() !== value);

  async function save(event: SubmitEvent) {
    event.preventDefault();
    const url = draft.trim();
    if (checking || !changed) return;
    checking = true;
    result = null;
    try {
      const accounts = url ? await checkUsageSource(url) : 0;
      await onChange(url);
      if (url) result = { ok: true, text: `Saved. It reports ${accounts} ${accounts === 1 ? 'account' : 'accounts'}.` };
    } catch (err) {
      result = { ok: false, text: err instanceof Error ? err.message : String(err) };
    } finally {
      checking = false;
    }
  }
</script>

<SettingRow
  label="Usage source"
  description="Optional. The address of a program of yours that reports account usage, for subscriptions Hermes has no figures for."
  controlId={id}
>
  {#snippet below()}
    <form class="flex gap-2" onsubmit={save}>
      <input
        {id}
        type="text"
        inputmode="url"
        spellcheck="false"
        autocapitalize="off"
        class="iris-input min-w-0 flex-1 px-2.5 py-1.5 font-mono text-scaled-[11px]"
        placeholder="http://127.0.0.1:9000/usage"
        aria-invalid={result && !result.ok ? 'true' : undefined}
        aria-describedby={result ? `${id}-result` : undefined}
        bind:value={draft}
        oninput={() => (result = null)}
      />
      <button type="submit" class="iris-control px-3 text-xs" disabled={!changed || checking}>{checking ? 'Checking…' : 'Save'}</button>
    </form>
    {#if result}
      <p id="{id}-result" role="status" class="mt-1.5 text-xs {result.ok ? 'iris-muted' : 'iris-status-tone-danger'}">{result.text}</p>
    {/if}
  {/snippet}
</SettingRow>

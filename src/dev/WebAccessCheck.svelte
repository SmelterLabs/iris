<script lang="ts">
  import ConfirmDialogHost from '../lib/components/ConfirmDialogHost.svelte';
  import WebAccessSection from '../lib/settings/sections/WebAccessSection.svelte';

  const scenarios = ['missing', 'available', 'ready', 'signedOut', 'notPermitted', 'unreadable', 'refused'];
  const current = new URLSearchParams(window.location.search).get('connect') ?? 'missing';
</script>

<div class="iris-settings-surface min-h-screen px-4 py-5 sm:px-6">
  <nav class="mx-auto mb-4 flex w-full max-w-2xl flex-wrap gap-1.5 text-[11px]" aria-label="Scenarios">
    {#each scenarios as scenario (scenario)}
      <a
        class="px-2.5 py-1 {scenario === current ? 'iris-control-active font-medium' : 'iris-control'}"
        href="?connect={scenario}&code=1&devices=1"
      >
        {scenario}
      </a>
    {/each}
  </nav>
  <div class="mx-auto w-full max-w-2xl space-y-3">
    <WebAccessSection />
  </div>
</div>
<ConfirmDialogHost />

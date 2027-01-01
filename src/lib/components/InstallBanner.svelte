<!--
  Offers to install Iris as an app to a person using it in a browser tab, where the
  browser's own bars take room above and below it. Shown by the web app only.
-->
<script lang="ts">
  import { installPrompt } from '../installPrompt.svelte';

  const advice = $derived(installPrompt.advice);
</script>

{#if advice}
  <div
    class="iris-hairline-b flex shrink-0 flex-wrap items-center gap-x-3 gap-y-2 px-3 py-2 text-xs compact:text-scaled-[13px]"
    role="region"
    aria-label="Install Iris"
    data-install-banner={advice.how}
    data-phone-ui
  >
    <p class="min-w-0 flex-1 basis-56 leading-relaxed iris-muted">
      <span class="font-medium iris-ink">Install Iris as an app</span> to use it full screen, without the browser's
      bars.
      {#if advice.how === 'steps'}{advice.steps}{/if}
      {#if advice.note}{advice.note}{/if}
    </p>
    <div class="flex shrink-0 items-center gap-2">
      {#if advice.how === 'button'}
        <button
          type="button"
          class="iris-btn-primary px-3 py-1 text-xs compact:px-4 compact:py-2.5 compact:text-sm"
          onclick={() => void installPrompt.install()}
          data-install-now
        >
          Install
        </button>
      {/if}
      <button
        type="button"
        class="iris-control px-3 py-1 text-xs compact:px-4 compact:py-2.5 compact:text-sm"
        onclick={() => installPrompt.dismiss()}
        data-install-dismiss
      >
        Not now
      </button>
    </div>
  </div>
{/if}

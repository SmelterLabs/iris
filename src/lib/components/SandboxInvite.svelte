<script lang="ts">
  import RightRailIcon from './RightRailIcon.svelte';

  /** Says what the Sandbox tab is for while none is set up and the tab is not in the strip. */
  let { onSetup }: { onSetup: () => void } = $props();
</script>

<div class="iris-card flex gap-3 p-3 text-left" data-sandbox-invite>
  <span class="mt-0.5 shrink-0 iris-accent-ink"><RightRailIcon name="browser" class="h-5 w-5" /></span>
  <div class="min-w-0 space-y-1.5">
    <h3 class="text-xs font-medium iris-ink">Work alongside your agent in a live browser</h3>
    <p class="text-scaled-[11px] leading-relaxed iris-muted">
      Connect a browser or desktop you run and it appears here, beside the chat. Watch an agent use
      it, take over to sign in, and keep your logins on your own machine.
    </p>
    <button type="button" class="iris-control px-2.5 py-1 text-scaled-[11px]" onclick={onSetup}>
      Set up a sandbox
    </button>
  </div>
</div>

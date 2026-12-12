<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import type { RightRailTabProps } from '../lib/rightRailTabs';

  /** A stand-in tab body for the right rail's component test. Not part of the app. */
  let { active, context, resizing = false }: RightRailTabProps = $props();

  const counts = ((globalThis as Record<string, unknown>).__railFixture ??= {
    mounts: 0,
    unmounts: 0,
  }) as { mounts: number; unmounts: number };

  onMount(() => {
    counts.mounts += 1;
  });
  onDestroy(() => {
    counts.unmounts += 1;
  });
</script>

<div
  data-fixture-body
  data-active={active}
  data-resizing={resizing}
  data-session={context.session?.id ?? ''}
>
  Fixture body
</div>

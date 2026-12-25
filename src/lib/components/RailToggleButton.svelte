<script lang="ts">
  /**
   * The button that opens and closes the workspace rail. It sits at the top right corner of
   * the main pane (the chat header, the Crons header, or the corner of the empty view), next
   * to the edge the rail opens from. `data-rail-toggle` is how the app finds it to hand the
   * focus back when the rail is closed from inside.
   */
  import { shortcutLabel } from '../shortcuts';
  import RightRailIcon from './RightRailIcon.svelte';

  interface Props {
    /** Whether the rail is open now. */
    open: boolean;
    onToggle: () => void;
    disabled?: boolean;
    class?: string;
  }

  let { open, onToggle, disabled = false, class: klass = '' }: Props = $props();

  const shortcut = shortcutLabel('app.toggleRightRail');
</script>

<button
  type="button"
  class="iris-tap inline-flex h-6 w-6 shrink-0 items-center justify-center compact:h-[36px] compact:w-[36px] {open ? 'iris-pill-active' : 'iris-pill'} {klass}"
  {disabled}
  aria-label="Toggle workspace rail"
  aria-pressed={open}
  aria-keyshortcuts="Control+Shift+R"
  title="Toggle workspace rail ({shortcut})"
  data-rail-toggle
  onclick={onToggle}
>
  <RightRailIcon name="rail" />
</button>

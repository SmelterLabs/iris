<script lang="ts">
  import { iconBody, type IconId } from '../labIcons';

  /**
   * One logo from the bundled set, drawn in the surrounding text colour and sized from the
   * surrounding font size. `label` names the lab or provider for assistive technology; the
   * name is never shown as text. Without a label the icon is decorative.
   */
  interface Props {
    icon: IconId;
    label?: string | null;
    class?: string;
  }

  let { icon, label = null, class: klass = '' }: Props = $props();
</script>

<svg
  class="iris-lab-icon {klass}"
  viewBox="0 0 24 24"
  fill="currentColor"
  fill-rule="evenodd"
  role={label ? 'img' : undefined}
  aria-label={label ?? undefined}
  aria-hidden={label ? undefined : 'true'}
  data-lab-icon={icon}
  focusable="false"
>
  <!-- Bundled static SVG from src/assets/lab-icons, never user data. -->
  {@html iconBody(icon)}
</svg>

<style>
  .iris-lab-icon {
    display: inline-block;
    flex: none;
    /* Never below 12px, where the logos stop being recognisable. */
    width: max(1.15em, 12px);
    height: max(1.15em, 12px);
    vertical-align: -0.2em;
  }
</style>

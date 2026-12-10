<script lang="ts">
  import { iconDrawing, scopeSvgIds, type IconId } from '../labIcons';

  /**
   * One logo from the bundled set, in its official colours and sized from the surrounding
   * font size. Every logo sits in the same square box with no backing shape. A mark that is
   * officially black or white takes the surrounding text colour, so it stays visible on a
   * dark theme. `label` names the product, lab or provider for assistive technology; the
   * name is never shown as text. Without a label the icon is decorative. `muted` draws the
   * logo grey and faint, for something that is not available.
   */
  interface Props {
    icon: IconId;
    label?: string | null;
    muted?: boolean;
    class?: string;
  }

  let { icon, label = null, muted = false, class: klass = '' }: Props = $props();

  const uid = $props.id();
  const drawing = $derived(iconDrawing(icon));
  const body = $derived(drawing.hasIds ? scopeSvgIds(drawing.body, uid) : drawing.body);
</script>

<svg
  class="iris-lab-icon {klass}"
  class:iris-lab-icon-muted={muted}
  viewBox="0 0 24 24"
  fill="currentColor"
  fill-rule={drawing.fillRule ?? undefined}
  role={label ? 'img' : undefined}
  aria-label={label ?? undefined}
  aria-hidden={label ? undefined : 'true'}
  data-lab-icon={icon}
  focusable="false"
>
  <!-- Bundled static SVG from src/assets/lab-icons, never user data. -->
  {@html body}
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
  .iris-lab-icon-muted {
    filter: grayscale(1);
    opacity: 0.55;
  }
</style>

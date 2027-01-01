<script lang="ts">
  import {
    ZOOM_REGION_ATTRIBUTE,
    ZOOM_SCROLL_ATTRIBUTE,
    textZoomIndicatorLabel,
    type ZoomRegion,
  } from '../textZoom';

  /**
   * A small note of the text size a region was just set to, e.g. "Chat 110%". It sits at
   * the top of the list or transcript of the region it is about, fades by itself and never takes the pointer or the
   * focus. `serial` changes on every size change so the fade starts over while the wheel
   * keeps turning.
   */
  interface Props {
    region: ZoomRegion;
    percent: number;
    serial: number;
  }

  let { region, percent, serial }: Props = $props();

  /**
   * Centre of the top edge of the region's scrolling part (below its header or search
   * box, which stay readable). Top centre of the window instead when the region is not on
   * screen or is covered by Settings (which makes the workspace inert).
   */
  const anchor = $derived.by(() => {
    void serial;
    if (region === 'app') return { x: window.innerWidth / 2, y: 56 };
    const root = document.querySelector(`[${ZOOM_REGION_ATTRIBUTE}="${region}"]`);
    const box = root?.querySelector(`[${ZOOM_SCROLL_ATTRIBUTE}]`) ?? root;
    const rect = box && !box.closest('[inert]') ? box.getBoundingClientRect() : null;
    if (!rect || rect.width === 0) return { x: window.innerWidth / 2, y: 56 };
    return { x: rect.left + rect.width / 2, y: rect.top + 10 };
  });
</script>

<div
  class="pointer-events-none fixed z-[70] -translate-x-1/2"
  style="left: {anchor.x}px; top: {anchor.y}px;"
  role="status"
>
  {#key serial}
    <div class="iris-float iris-zoom-indicator whitespace-nowrap px-3 py-1.5 text-xs font-medium tabular-nums iris-ink">
      {textZoomIndicatorLabel(region, percent)}
    </div>
  {/key}
</div>

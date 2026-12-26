/**
 * How much of the window the on-screen keyboard covers, as `--iris-covered-top` and
 * `--iris-covered-bottom` on the root element.
 *
 * A phone's browser slides the keyboard over the page without telling the layout: what is
 * fixed to the bottom of the window is then behind it. `theme/phone.css` places dialogs,
 * Settings and the workspace rail inside what is left.
 */
export function followKeyboardInset(view: VisualViewport | null = window.visualViewport ?? null): () => void {
  if (!view) return () => {};
  const style = document.documentElement.style;
  const set = (name: string, px: number) => {
    const covered = Math.round(px);
    if (covered > 0) style.setProperty(name, `${covered}px`);
    else style.removeProperty(name);
  };
  const update = () => {
    // Zoomed in, the visible part is small because it was asked for, not because it is covered.
    const zoomed = view.scale > 1.01;
    set('--iris-covered-top', zoomed ? 0 : view.offsetTop);
    set('--iris-covered-bottom', zoomed ? 0 : window.innerHeight - view.offsetTop - view.height);
  };
  update();
  view.addEventListener('resize', update);
  view.addEventListener('scroll', update);
  return () => {
    view.removeEventListener('resize', update);
    view.removeEventListener('scroll', update);
    set('--iris-covered-top', 0);
    set('--iris-covered-bottom', 0);
  };
}

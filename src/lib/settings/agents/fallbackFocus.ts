import { tick } from 'svelte';

/** Capture before inert blurs the button. A host write can remount the entire editor. */
export function captureFallbackFocus() {
  const opener = document.activeElement;
  if (!(opener instanceof HTMLElement)) return null;
  const scope = opener.closest('[data-agent-fallback], [data-global-fallback]');
  if (!scope) return null;

  const row = opener.closest<HTMLElement>('[data-fallback-entry]');
  const key = row?.dataset.fallbackEntry;
  const index = row ? Array.from(scope.querySelectorAll('[data-fallback-entry]')).indexOf(row) : 0;
  const action = opener.dataset.fallbackAction;

  const restore = async () => {
    await tick();
    if (!scope.isConnected) return;
    // A slow save must not pull focus back from a different control or dialog.
    if (document.activeElement !== document.body && document.activeElement !== opener) return;
    if (opener.isConnected && !opener.matches(':disabled')) {
      opener.focus();
      return;
    }

    // Follow the model across moves, including a move that disabled its own button.
    const rows = [...scope.querySelectorAll<HTMLElement>('[data-fallback-entry]')];
    const moved = rows.find((item) => item.dataset.fallbackEntry === key);
    const control = moved && action
      ? moved.querySelector<HTMLElement>(`[data-fallback-action="${action}"]:enabled`)
        ?? moved.querySelector<HTMLElement>('[data-fallback-action="reorder"]:enabled')
      : null;
    // A removed row leaves its neighbour or the empty picker as the next editing stop.
    const next = rows[Math.min(index, rows.length - 1)] ?? scope;
    const target = control
      ?? next.querySelector<HTMLElement>('[data-model-picker-trigger]')
      ?? scope.querySelector<HTMLElement>('button:enabled');
    target?.focus();
  };

  return { opener, restore };
}

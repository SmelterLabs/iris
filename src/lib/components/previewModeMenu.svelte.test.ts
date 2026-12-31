// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import PreviewModeMenu, { IRIS_RELEASES_URL, type PreviewDemoAction } from './PreviewModeMenu.svelte';

let mounted: Record<string, unknown> | null = null;

function openMenu(onDemo: (action: PreviewDemoAction) => void) {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted = mount(PreviewModeMenu, { target, props: { onDemo } });
  flushSync();
  return document.querySelector<HTMLButtonElement>('[data-testid="preview-mode-badge"]')!;
}

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('PreviewModeMenu', () => {
  it('opens a quiet popover with guided demos and the GitHub Releases download link', () => {
    const chosen: PreviewDemoAction[] = [];
    const badge = openMenu((action) => chosen.push(action));

    expect(badge.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[data-preview-popover]')).toBeNull();

    badge.click();
    flushSync();
    expect(badge.getAttribute('aria-expanded')).toBe('true');

    const popover = document.querySelector('[data-preview-popover]');
    expect(popover).not.toBeNull();
    expect(popover?.getAttribute('role')).toBe('dialog');

    const download = popover?.querySelector<HTMLAnchorElement>('[data-preview-download]');
    expect(download?.getAttribute('href')).toBe(IRIS_RELEASES_URL);
    expect(download?.getAttribute('target')).toBe('_blank');

    for (const action of [
      'waiting-list',
      'diff-artifact',
      'trigger-approval',
      'trigger-fallback',
      'trigger-compact',
    ] as const) {
      if (!document.querySelector('[data-preview-popover]')) {
        badge.click();
        flushSync();
      }
      const button = document.querySelector<HTMLButtonElement>(`[data-preview-demo="${action}"]`);
      expect(button).not.toBeNull();
      button!.click();
      flushSync();
      expect(document.querySelector('[data-preview-popover]')).toBeNull();
    }

    expect(chosen).toEqual([
      'waiting-list',
      'diff-artifact',
      'trigger-approval',
      'trigger-fallback',
      'trigger-compact',
    ]);
  });

  it('closes on Escape and restores focus to the Preview mode pill', () => {
    const onDemo = vi.fn();
    const badge = openMenu(onDemo);

    badge.click();
    flushSync();
    expect(document.querySelector('[data-preview-popover]')).not.toBeNull();

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(document.querySelector('[data-preview-popover]')).toBeNull();
    expect(document.activeElement).toBe(badge);
    expect(onDemo).not.toHaveBeenCalled();
  });
});

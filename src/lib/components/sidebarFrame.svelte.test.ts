// @vitest-environment jsdom
import { createRawSnippet, flushSync, mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import SidebarFrame from './SidebarFrame.svelte';

let mounted: ReturnType<typeof mount> | null = null;
afterEach(() => {
  if (mounted) unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

it('closes the drawer on Escape unless something else took the key', () => {
  const onCloseMobileDrawer = vi.fn();
  mounted = mount(SidebarFrame, {
    target: document.body,
    props: {
      width: 260,
      collapsed: false,
      drawer: true,
      mobileDrawerOpen: true,
      onCloseMobileDrawer,
      onWidthChange: () => {},
      children: createRawSnippet(() => ({ render: () => '<input aria-label="Search sessions">' })),
    },
  });
  flushSync();
  const press = () =>
    document.querySelector('input')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
  document.body.insertAdjacentHTML('beforeend', '<div role="menu"></div>');
  press();
  expect(onCloseMobileDrawer).not.toHaveBeenCalled();
  document.querySelector('[role="menu"]')!.remove();
  press();
  expect(onCloseMobileDrawer).toHaveBeenCalledOnce();
});

// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { SlashItem } from '../slashCommands';
import SlashPalette from './SlashPalette.svelte';

const ITEMS: SlashItem[] = [
  { kind: 'command', name: 'new', usage: '/new', description: 'Start a new chat' },
  { kind: 'skill', name: 'review', usage: '/review', description: 'Review the active diff', category: 'workflow' },
];

const mounted: Array<ReturnType<typeof mount>> = [];

afterEach(() => {
  while (mounted.length > 0) unmount(mounted.pop()!);
  document.body.innerHTML = '';
});

describe('SlashPalette', () => {
  it('explains that picking an item runs commands or inserts into the composer', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(SlashPalette, {
        target,
        props: {
          items: ITEMS,
          selectedIndex: 0,
          loadingSkills: false,
          onSelect: vi.fn(),
          onHover: vi.fn(),
        },
      }),
    );
    flushSync();

    const header = target.querySelector('[data-slash-palette]')?.textContent ?? '';
    expect(header).toContain('Commands & Agent Skills');
    expect(header).toContain('2 shown · Tab/Enter to run or insert');
    expect(header).not.toContain('Tab/Enter to insert');
  });

  it('shows Loading skills… while skills are still loading', () => {
    const target = document.createElement('div');
    document.body.appendChild(target);
    mounted.push(
      mount(SlashPalette, {
        target,
        props: {
          items: ITEMS,
          selectedIndex: 0,
          loadingSkills: true,
          onSelect: vi.fn(),
          onHover: vi.fn(),
        },
      }),
    );
    flushSync();

    expect(target.textContent).toContain('Loading skills…');
  });
});

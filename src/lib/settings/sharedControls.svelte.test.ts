// @vitest-environment jsdom
/**
 * Component tests for the shared Settings building blocks: SettingGroup, SettingRow,
 * Switch, ChoiceGroup (joined buttons) and AdvancedBlock, including keyboard use and
 * screen-reader names.
 */
import { createRawSnippet, flushSync, mount, tick, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import AdvancedBlock from './AdvancedBlock.svelte';
import ChoiceGroup from './ChoiceGroup.svelte';
import SettingGroup from './SettingGroup.svelte';
import SettingRow from './SettingRow.svelte';
import Switch from './Switch.svelte';

const mounted: Array<Record<string, unknown>> = [];

const raw = (html: string) => createRawSnippet(() => ({ render: () => html }));

afterEach(async () => {
  for (const instance of mounted.splice(0)) await unmount(instance);
  document.body.innerHTML = '';
});

describe('Switch', () => {
  it('exposes role="switch", aria-label and aria-checked, and toggles on click', () => {
    const onChange = vi.fn();
    const props = $state({ checked: false, label: 'Auto-name sessions', onChange });
    mounted.push(mount(Switch, { target: document.body, props }));
    flushSync();

    const btn = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    expect(btn).not.toBeNull();
    expect(btn.getAttribute('aria-label')).toBe('Auto-name sessions');
    expect(btn.getAttribute('aria-checked')).toBe('false');

    btn.click();
    expect(onChange).toHaveBeenCalledExactlyOnceWith(true);

    props.checked = true;
    flushSync();
    expect(btn.getAttribute('aria-checked')).toBe('true');

    btn.click();
    expect(onChange).toHaveBeenLastCalledWith(false);
  });

  it('toggles on Space and Enter keys, and ignores other keys or clicks when disabled', () => {
    const onChange = vi.fn();
    const props = $state({ checked: false, label: 'Show status bar', disabled: false, onChange });
    mounted.push(mount(Switch, { target: document.body, props }));
    flushSync();

    const btn = document.querySelector<HTMLButtonElement>('[role="switch"]')!;
    btn.focus();

    const space = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    btn.dispatchEvent(space);
    expect(space.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenLastCalledWith(true);

    props.checked = true;
    flushSync();

    const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    btn.dispatchEvent(enter);
    expect(enter.defaultPrevented).toBe(true);
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith(false);

    const arrow = new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true });
    btn.dispatchEvent(arrow);
    expect(arrow.defaultPrevented).toBe(false);
    expect(onChange).toHaveBeenCalledTimes(2);

    props.disabled = true;
    flushSync();
    btn.click();
    btn.dispatchEvent(new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true }));
    expect(onChange).toHaveBeenCalledTimes(2);
  });
});

describe('ChoiceGroup', () => {
  const choices = [
    { value: 'narrow', label: 'Narrow' },
    { value: 'comfortable', label: 'Comfortable' },
    { value: 'wide', label: 'Wide' },
    { value: 'full', label: 'Full' },
  ] as const;

  it('renders joined radio buttons with roving tabindex and applies clicks', () => {
    const onChange = vi.fn();
    const props = $state({ label: 'Chat width', value: 'comfortable' as string, choices, onChange });
    mounted.push(mount(ChoiceGroup, { target: document.body, props: props as never }));
    flushSync();

    const group = document.querySelector<HTMLElement>('[role="radiogroup"][aria-label="Chat width"]')!;
    expect(group).not.toBeNull();
    const radios = [...group.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
    expect(radios.map((r) => r.textContent?.trim())).toEqual(['Narrow', 'Comfortable', 'Wide', 'Full']);
    expect(radios.map((r) => r.getAttribute('aria-checked'))).toEqual(['false', 'true', 'false', 'false']);
    expect(radios.map((r) => r.tabIndex)).toEqual([-1, 0, -1, -1]);

    // Clicking the already-selected option does not fire onChange.
    radios[1].click();
    expect(onChange).not.toHaveBeenCalled();

    radios[2].click();
    expect(onChange).toHaveBeenCalledExactlyOnceWith('wide');
  });

  it('supports ArrowLeft, ArrowRight, ArrowUp, ArrowDown, Home and End with wrapping focus', async () => {
    const onChange = vi.fn((next: string) => {
      props.value = next;
    });
    const props = $state({ label: 'Chat width', value: 'narrow' as string, choices, onChange });
    mounted.push(mount(ChoiceGroup, { target: document.body, props: props as never }));
    flushSync();

    const group = document.querySelector<HTMLElement>('[role="radiogroup"]')!;
    const radio = (v: string) => group.querySelector<HTMLButtonElement>(`[data-choice="${v}"]`)!;
    radio('narrow').focus();

    async function press(key: string) {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true });
      group.dispatchEvent(event);
      flushSync();
      await tick();
      return event;
    }

    // Left from first wraps to last.
    expect((await press('ArrowLeft')).defaultPrevented).toBe(true);
    expect(props.value).toBe('full');
    expect(document.activeElement).toBe(radio('full'));

    // Right from last wraps to first.
    await press('ArrowRight');
    expect(props.value).toBe('narrow');
    expect(document.activeElement).toBe(radio('narrow'));

    // Down moves forward, Up moves backward.
    await press('ArrowDown');
    expect(props.value).toBe('comfortable');
    expect(document.activeElement).toBe(radio('comfortable'));

    await press('ArrowUp');
    expect(props.value).toBe('narrow');
    expect(document.activeElement).toBe(radio('narrow'));

    // End jumps to last, Home jumps to first.
    await press('End');
    expect(props.value).toBe('full');
    expect(document.activeElement).toBe(radio('full'));

    await press('Home');
    expect(props.value).toBe('narrow');
    expect(document.activeElement).toBe(radio('narrow'));
  });

  it('does not change value on click or keyboard when disabled', async () => {
    const onChange = vi.fn();
    mounted.push(
      mount(ChoiceGroup, {
        target: document.body,
        props: { label: 'Update channel', value: 'stable', choices, disabled: true, onChange } as never,
      }),
    );
    flushSync();

    const group = document.querySelector<HTMLElement>('[role="radiogroup"]')!;
    expect(group.getAttribute('aria-disabled')).toBe('true');
    group.querySelector<HTMLButtonElement>('[data-choice="wide"]')!.click();
    group.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }));
    await tick();
    expect(onChange).not.toHaveBeenCalled();
  });
});

describe('SettingGroup and SettingRow', () => {
  it('renders a headed card with accessible landmark and optional note and action', () => {
    mounted.push(
      mount(SettingGroup, {
        target: document.body,
        props: {
          title: 'Theme',
          note: 'This device only',
          action: raw('<button type="button">Reset</button>'),
          children: raw('<div data-child="1">Row 1</div>'),
        },
      }),
    );
    flushSync();

    const section = document.querySelector('section')!;
    const heading = section.querySelector('h2')!;
    expect(heading.textContent?.trim()).toBe('Theme');
    expect(section.getAttribute('aria-labelledby')).toBe(heading.id);
    expect(section.textContent).toContain('This device only');
    expect(section.querySelector('button')?.textContent?.trim()).toBe('Reset');
    expect(section.querySelector('.iris-setting-card > [data-child="1"]')?.textContent).toBe('Row 1');
  });

  it('renders a row with label linked to controlId, description, sub indentation and below slot', () => {
    mounted.push(
      mount(SettingRow, {
        target: document.body,
        props: {
          label: 'Port',
          description: 'Home-network listener port.',
          controlId: 'port-input',
          sub: true,
          children: raw('<input id="port-input" type="text" />'),
          below: raw('<p data-extra>Extra note</p>'),
        },
      }),
    );
    flushSync();

    const row = document.querySelector<HTMLElement>('[data-setting-row]')!;
    expect(row.classList.contains('iris-setting-row-sub')).toBe(true);
    const label = row.querySelector('label')!;
    expect(label.getAttribute('for')).toBe('port-input');
    expect(label.textContent?.trim()).toBe('Port');
    expect(row.textContent).toContain('Home-network listener port.');
    expect(row.querySelector('[data-extra]')?.textContent).toBe('Extra note');
  });
});

describe('AdvancedBlock', () => {
  it('starts closed by default and opens when toggled', () => {
    mounted.push(
      mount(AdvancedBlock, {
        target: document.body,
        props: {
          summary: '2 options',
          children: raw('<div data-inner-setting>Connection mode</div>'),
        },
      }),
    );
    flushSync();

    const details = document.querySelector<HTMLDetailsElement>('details[data-setting-advanced]')!;
    expect(details).not.toBeNull();
    expect(details.open).toBe(false);
    expect(details.querySelector('summary')?.textContent).toContain('Advanced');
    expect(details.querySelector('summary')?.textContent).toContain('2 options');

    details.open = true;
    flushSync();
    expect(details.open).toBe(true);
    expect(details.querySelector('[data-inner-setting]')?.textContent).toBe('Connection mode');
  });
});

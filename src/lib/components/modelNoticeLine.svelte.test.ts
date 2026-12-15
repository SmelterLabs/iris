// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it } from 'vitest';
import type { ModelNotice } from '../types';
import ModelNoticeLine from './ModelNoticeLine.svelte';

const mounted: Array<Record<string, unknown>> = [];

function render(notice: ModelNotice): HTMLElement {
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ModelNoticeLine, { target, props: { notice } }));
  flushSync();
  return target.querySelector<HTMLElement>('[data-model-notice]')!;
}

const ids = (root: ParentNode, selector: string) =>
  [...root.querySelectorAll(`${selector} [data-model-id]`)].map((el) => el.getAttribute('data-model-id'));

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('model notice line', () => {
  it('names the models that could not answer and the one that did', () => {
    const line = render({
      runId: 'run-1',
      turnId: null,
      kind: 'switched',
      tried: [
        { provider: 'provider-alpha', model: 'alpha-large' },
        { provider: 'provider-beta', model: 'beta-one' },
        { provider: 'provider-gamma', model: 'gamma-one' },
      ],
      reason: 'rate limited',
    });
    expect(line.getAttribute('data-model-notice')).toBe('switched');
    expect(ids(line, '[data-model-notice-failed]')).toEqual(['alpha-large', 'beta-one']);
    expect(ids(line, '[data-model-notice-used]')).toEqual(['gamma-one']);
    expect(line.textContent).toContain('could not answer (rate limited)');
    // Read out as one sentence with readable names, never raw ids.
    expect(line.getAttribute('aria-label')).toBe(
      'Alpha Large, Beta One could not answer (rate limited). This turn used Gamma One.',
    );
  });

  it('lists every model tried when none could answer', () => {
    const line = render({
      runId: 'run-2',
      turnId: 'turn-4',
      kind: 'exhausted',
      tried: [
        { provider: 'provider-alpha', model: 'alpha-large' },
        { provider: null, model: 'beta-one' },
      ],
      reason: null,
    });
    expect(line.getAttribute('data-model-notice')).toBe('exhausted');
    expect(ids(line, '[data-model-notice-tried]')).toEqual(['alpha-large', 'beta-one']);
    expect(line.querySelector('[data-model-notice-used]')).toBeNull();
    expect(line.textContent).toContain('No model could answer this turn. Tried, in order:');
  });

  it('renders a quiet routed notice with effort and never shows fallback failure wording', () => {
    const line = render({
      runId: 'run-3',
      turnId: 'turn-5',
      kind: 'routed',
      tried: [{ provider: 'provider-beta', model: 'beta-one' }],
      reason: 'computer_use',
      route: 'computer_use',
      effort: 'medium',
    });
    expect(line.getAttribute('data-model-notice')).toBe('routed');
    expect(ids(line, '[data-model-notice-used]')).toEqual(['beta-one']);
    expect(line.querySelector('[data-model-notice-failed]')).toBeNull();
    expect(line.querySelector('[data-model-notice-effort]')?.textContent).toBe('(Medium)');
    expect(line.textContent).toContain('Used');
    expect(line.textContent).toContain('for computer use');
    expect(line.textContent).not.toContain('could not answer');
    expect(line.getAttribute('aria-label')).toBe('Used Beta One (Medium) for computer use.');
  });

  it('omits effort parentheses when a routed notice reports no effort', () => {
    const line = render({
      runId: 'run-4',
      turnId: null,
      kind: 'routed',
      tried: [{ provider: 'provider-beta', model: 'beta-two' }],
      reason: null,
      route: 'computer_use',
      effort: null,
    });
    expect(line.getAttribute('data-model-notice')).toBe('routed');
    expect(line.querySelector('[data-model-notice-effort]')).toBeNull();
    expect(line.getAttribute('aria-label')).toBe('Used Beta Two for computer use.');
  });
});

// @vitest-environment jsdom
/**
 * The context ring beside the composer's Send button: how much of it is drawn and in which
 * colour, the unknown state, the tooltip and accessible name, and the popover with
 * Clear context.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClearContextState } from '../contextRing';
import type { SessionMetricsView } from '../statusBar';
import ContextRing from './ContextRing.svelte';

function metrics(used: number, max: number, over: Partial<SessionMetricsView> = {}): SessionMetricsView {
  return {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: null,
    gatewayNow: null,
    model: 'alpha-large',
    provider: 'provider-alpha',
    tokenScope: 'turn',
    tokens: {
      input: null, prompt: null, output: null, cacheRead: null, cacheWrite: null,
      reasoning: null, total: null, apiCalls: null,
    },
    context: { used, max, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
    fetchedAtMs: 0,
    cacheWarmUntilMs: null,
    ...over,
  } as SessionMetricsView;
}

const CAN_CLEAR: ClearContextState = { available: true, reason: null };
const mounted: Array<Record<string, unknown>> = [];

function render(overrides: Record<string, unknown> = {}) {
  const props = $state({
    metrics: metrics(76_800, 400_000) as SessionMetricsView | null,
    clear: CAN_CLEAR,
    onClear: vi.fn(),
    ...overrides,
  });
  const target = document.createElement('div');
  document.body.appendChild(target);
  mounted.push(mount(ContextRing as never, { target, props } as never));
  flushSync();
  return props;
}

const ring = () => document.querySelector<HTMLElement>('[data-context-ring]')!;
const button = () => ring().querySelector('button')!;
const arc = () => ring().querySelector<SVGCircleElement>('.context-ring-arc');
const tip = () => ring().querySelector<HTMLElement>('[role="tooltip"]')!;
const popover = () => document.querySelector<HTMLElement>('[data-context-popover]');
const clearButton = () =>
  [...(popover()?.querySelectorAll('button') ?? [])].find((b) => b.textContent?.trim() === 'Clear context')!;

async function open() {
  button().click();
  flushSync();
  await Promise.resolve();
  flushSync();
}

afterEach(() => {
  for (const component of mounted.splice(0)) unmount(component);
  document.body.innerHTML = '';
});

describe('the ring', () => {
  it('draws the share in use, calm at low usage', () => {
    render();
    expect(ring().dataset.tone).toBe('calm');
    expect(arc()?.getAttribute('stroke-dasharray')).toBe('19 100');
    // Drawn from 12 o'clock, clockwise.
    expect(arc()?.getAttribute('transform')).toBe('rotate(-90 8 8)');
  });

  it('turns amber when usage is high and red when nearly full', () => {
    const props = render({ metrics: metrics(150_000, 200_000) });
    expect(ring().dataset.tone).toBe('warn');
    expect(arc()?.getAttribute('stroke-dasharray')).toBe('75 100');

    props.metrics = metrics(188_000, 200_000);
    flushSync();
    expect(ring().dataset.tone).toBe('danger');
    expect(arc()?.getAttribute('stroke-dasharray')).toBe('94 100');
  });

  it('keeps a small share visible', () => {
    render({ metrics: metrics(2_000, 400_000) });
    expect(arc()?.getAttribute('stroke-dasharray')).toBe('4 100');
  });

  it('is empty and muted, never 0%, while the size is unknown', () => {
    render({ metrics: null });
    expect(ring().dataset.tone).toBe('unknown');
    expect(arc()).toBeNull();
    expect(ring().querySelector('.context-ring-track')).not.toBeNull();
    expect(button().getAttribute('aria-label')).toContain('not known yet');
    expect(button().getAttribute('aria-label')).not.toMatch(/\d%/);
  });

  it('carries the percentage and the tokens in its accessible name', () => {
    render();
    expect(button().getAttribute('aria-label')).toBe('Context window: 19% used, 76.8k of 400k tokens');
  });

  it('follows the session in view: no figure is carried over', () => {
    const props = render({ metrics: metrics(180_000, 200_000) });
    expect(ring().dataset.tone).toBe('danger');

    // Another session whose figures are not known yet.
    props.metrics = null;
    flushSync();
    expect(ring().dataset.tone).toBe('unknown');
    expect(arc()).toBeNull();
    expect(tip().textContent).not.toMatch(/\d%/);

    // Back, or after a turn: the new figures.
    props.metrics = metrics(20_000, 200_000);
    flushSync();
    expect(ring().dataset.tone).toBe('calm');
    expect(arc()?.getAttribute('stroke-dasharray')).toBe('10 100');
  });
});

describe('the tooltip', () => {
  it('shows on hover and on keyboard focus, and Escape dismisses it', () => {
    render();
    expect(tip().hidden).toBe(true);

    ring().dispatchEvent(new PointerEvent('pointerenter'));
    flushSync();
    expect(tip().hidden).toBe(false);
    expect(tip().classList.contains('iris-float')).toBe(true);
    expect(tip().textContent).toBe('Context window: 19% used\n76.8k of 400k tokens');
    ring().dispatchEvent(new PointerEvent('pointerleave'));
    flushSync();
    expect(tip().hidden).toBe(true);

    button().focus();
    flushSync();
    expect(tip().hidden).toBe(false);
    expect(button().getAttribute('aria-describedby')).toBe(tip().id);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    flushSync();
    expect(tip().hidden).toBe(true);
  });
});

describe('the popover', () => {
  it('opens on a click with the figures and Clear context', async () => {
    const props = render();
    await open();
    expect(popover()).not.toBeNull();
    expect(popover()!.classList.contains('iris-float')).toBe(true);
    expect(popover()!.getAttribute('role')).toBe('dialog');
    expect(popover()!.textContent).toContain('19%');
    expect(popover()!.textContent).toContain('76,800 of 400,000 tokens');
    expect(button().getAttribute('aria-expanded')).toBe('true');
    // The tooltip gives way to the popover.
    expect(tip().hidden).toBe(true);

    clearButton().click();
    flushSync();
    expect(props.onClear).toHaveBeenCalledTimes(1);
    expect(popover()).toBeNull();
  });

  it('disables Clear context with the reason when it cannot run', async () => {
    const props = render({
      clear: { available: false, reason: 'Wait for the running turn to finish, then clear the context.' },
    });
    await open();
    expect(clearButton().disabled).toBe(true);
    const why = document.getElementById(clearButton().getAttribute('aria-describedby')!)!;
    expect(why.textContent).toContain('Wait for the running turn to finish');
    clearButton().click();
    expect(props.onClear).not.toHaveBeenCalled();
  });

  it('closes on Escape and on a press outside', async () => {
    render();
    await open();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    flushSync();
    expect(popover()).toBeNull();
    expect(document.activeElement).toBe(button());

    await open();
    document.body.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));
    flushSync();
    expect(popover()).toBeNull();
  });

  it('shows a dash, not a figure, while the size is unknown', async () => {
    render({ metrics: null });
    await open();
    expect(popover()!.textContent).toContain('—');
    expect(popover()!.textContent).not.toMatch(/\d%/);
  });
});

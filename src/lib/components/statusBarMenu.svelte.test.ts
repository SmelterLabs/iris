// @vitest-environment jsdom
/**
 * Right-click on the status bar: copy the usage figures, and take single items off the bar
 * or put them back.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetContextMenuForTest } from '../contextMenu.svelte';
import { chooseMenuItem, menuItemById, menuLabels, rightClick, shownMenu } from '../contextMenus/menuTestKit';
import { parseHiddenStatusItems, toSessionMetricsView } from '../statusBar';
import type { RunUsage } from '../types';
import StatusBar from './StatusBar.svelte';

const writeText = vi.fn(async (_text: string) => {});
const USAGE: RunUsage = { input_tokens: 1200, output_tokens: 640, total_tokens: 1840 };
const METRICS = toSessionMetricsView(
  {
    bridgeAvailable: true,
    source: 'last_turn',
    capturedAt: 1_700_000_000,
    gatewayNow: 1_700_000_000,
    model: 'model-one',
    provider: 'provider-one',
    tokenScope: 'turn',
    tokens: { input: 1200, prompt: 84000, output: 640, cacheRead: null, cacheWrite: null, reasoning: null, total: 84640, apiCalls: 1 },
    context: { used: 84000, max: 200000, estimated: false, maxDefaulted: false, compressions: 0 },
    cache: { warmUntil: null, tier: null, confidence: null, reason: null },
  },
  1_700_000_000_000,
);
let mounted: Record<string, unknown> | null = null;

function render(initial: Record<string, unknown> = {}) {
  const changes: string[][] = [];
  const props = $state({
    density: 'comfortable',
    sessionActive: true,
    metrics: null,
    lastUsage: USAGE,
    sessionModel: 'model-one',
    liveRate: null,
    lastRate: null,
    streaming: false,
    appVersion: '1.2.3',
    buildSha: 'abc1234',
    buildDate: '2026-01-01',
    deployStatus: null,
    deployCheckedAtMs: null,
    hermesVersion: '0.9.0',
    hermesHostName: 'Local Host',
    onOpenUpdate: () => {},
    hiddenItems: [] as string[],
    accountUsage: [] as unknown[],
    // The owner applies and saves the choice, as the app does.
    onHiddenItemsChange: ((next: string[]) => {
      changes.push(next);
      props.hiddenItems = next;
    }) as ((next: string[]) => void) | null,
    ...initial,
  });
  mounted = mount(StatusBar as never, { target: document.body, props } as never);
  flushSync();
  return { props, changes };
}

const bar = () => document.querySelector<HTMLElement>('footer')!;
const segmentIds = () =>
  [...new Set([...document.querySelectorAll<HTMLElement>('[data-segment]')].map((el) => el.dataset.segment))];

beforeEach(() => {
  _resetContextMenuForTest({ desktop: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} unobserve() {} });
  vi.stubGlobal('navigator', { ...navigator, clipboard: { writeText } });
  writeText.mockClear();
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  _resetContextMenuForTest();
  vi.unstubAllGlobals();
  document.body.innerHTML = '';
});

describe('status bar right-click', () => {
  it('offers the usage figures and one show or hide item per status item', () => {
    render();
    const event = rightClick(bar());
    expect(event.defaultPrevented).toBe(true);
    expect(shownMenu()!.getAttribute('aria-label')).toBe('Status bar');
    expect(menuLabels()).toEqual([
      'Copy usage figures',
      '—',
      'Hide prompt cache',
      'Hide turn tokens',
      'Hide tokens per second',
      'Hide message count',
      'Hide GPU status',
      'Hide account usage',
      'Hide commits behind',
      'Hide Hermes version',
      'Hide Iris version',
    ]);
  });

  it('copies the session figures as lines of text', async () => {
    render();
    rightClick(bar());
    chooseMenuItem('copy-usage');
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledTimes(1);
    const copied = writeText.mock.calls[0][0];
    expect(copied.split('\n').length).toBeGreaterThan(1);
    for (const line of copied.split('\n')) expect(line).toMatch(/^[^:]+: \S/);
    // The versions on the right are not usage figures.
    expect(copied).not.toContain('1.2.3');
  });

  it('shows Copy usage figures off while no session is in view', () => {
    render({ sessionActive: false });
    rightClick(bar());
    expect(menuItemById('copy-usage')!.getAttribute('aria-disabled')).toBe('true');
    expect(menuItemById('copy-usage')!.title).toBe('Open a session to see its figures');
  });

  it('takes an item off the bar, reports the choice, and offers to show it again', () => {
    const { changes } = render();
    expect(segmentIds()).toContain('hermes-version');
    rightClick(bar());
    chooseMenuItem('toggle-hermes-version');
    expect(changes).toEqual([['hermes-version']]);
    expect(segmentIds()).not.toContain('hermes-version');
    expect(segmentIds()).toContain('version');

    rightClick(bar());
    expect(menuItemById('toggle-hermes-version')!.textContent).toContain('Show Hermes version');
    chooseMenuItem('toggle-hermes-version');
    expect(changes.at(-1)).toEqual([]);
    expect(segmentIds()).toContain('hermes-version');
  });

  it('leaves hidden figures out of the bar and still copies them', async () => {
    render({ hiddenItems: ['turn-tokens'] });
    expect(segmentIds()).not.toContain('turn-tokens');
    rightClick(bar());
    chooseMenuItem('copy-usage');
    await Promise.resolve();
    expect(writeText.mock.calls[0][0]).toMatch(/Turn tokens: 1\.2k in/);
  });

  it('has no context item: the ring lives in the composer', async () => {
    render({ metrics: METRICS });
    expect(segmentIds()).toEqual(['turn-tokens', 'hermes-version', 'version']);
    expect(bar().querySelector('[data-context-ring]')).toBeNull();
    expect(bar().textContent).not.toMatch(/42%|Context/);
    rightClick(bar());
    expect(menuItemById('toggle-context')).toBeNull();
    expect(menuLabels().join('\n')).not.toMatch(/context/i);
    // The copied figures still give the context window, as text.
    chooseMenuItem('copy-usage');
    await Promise.resolve();
    expect(writeText.mock.calls[0][0].split('\n')[0]).toBe('Context window: 42% (84k of 200k tokens)');
  });

  it('ignores stored choices to hide retired items such as context and hermes-update', () => {
    // What a config saved by an older version still holds, read the way the app reads it.
    const { changes } = render({ hiddenItems: parseHiddenStatusItems(['context', 'hermes-update', 'rate']) });
    expect(segmentIds()).toEqual(['turn-tokens', 'hermes-version', 'version']);
    rightClick(bar());
    expect(menuItemById('toggle-context')).toBeNull();
    expect(menuItemById('toggle-hermes-update')).toBeNull();
    chooseMenuItem('toggle-rate');
    expect(changes).toEqual([[]]);
  });

  it('draws the bar unchanged when a raw stored list still names the context item', () => {
    render({ hiddenItems: ['context'] });
    expect(segmentIds()).toEqual(['turn-tokens', 'hermes-version', 'version']);
  });

  it('shows the message count of the open session, on by default, and lets it be hidden', () => {
    const { changes } = render({ messageCount: 201 });
    expect(segmentIds()).toEqual(['turn-tokens', 'messages', 'hermes-version', 'version']);
    const item = bar().querySelector<HTMLElement>('[data-segment="messages"]')!;
    expect(item.querySelector('[aria-hidden]')!.textContent).toBe('201 msgs');
    expect(item.title).toBe('201 messages in this session.');
    rightClick(bar());
    chooseMenuItem('toggle-messages');
    expect(changes).toEqual([['messages']]);
    expect(segmentIds()).not.toContain('messages');
    rightClick(bar());
    expect(menuItemById('toggle-messages')!.textContent).toContain('Show message count');
  });

  it('leaves out figures it does not have, and keeps them with the reason on the Status page', () => {
    const rate = { tokensPerSecond: 40, outputTokens: 400, generationMs: 10_000, timeToFirstTokenMs: null, approximate: false };
    const { props } = render({ lastUsage: null });
    expect(segmentIds()).toEqual(['hermes-version', 'version']);

    // A first turn shows its rate once there is one, and the item then keeps its place.
    Object.assign(props, { streaming: true, liveRate: rate });
    flushSync();
    expect(segmentIds()).toContain('rate');
    Object.assign(props, { liveRate: null, lastRate: rate });
    flushSync();
    expect(segmentIds()).toContain('rate');

    unmount(mounted!);
    render({ lastUsage: null, asPage: true });
    expect(segmentIds()).toEqual(expect.arrayContaining(['cache', 'turn-tokens', 'rate']));
    expect(document.body.textContent).toContain('Shown after a turn finishes in this window.');
  });

  it('has no message count while no session is in view', () => {
    render({ sessionActive: false, messageCount: null });
    expect(segmentIds()).toEqual(['hermes-version', 'version']);
  });

  it('offers no show or hide where the choice cannot be saved', () => {
    render({ onHiddenItemsChange: null });
    rightClick(bar());
    expect(menuLabels()).toEqual(['Copy usage figures']);
  });

  it('renders the right-side Account Usage strip with provider icons, percentages, and refresh', () => {
    const onRefreshAccountUsage = vi.fn();
    const { props } = render({
      accountUsage: [
        { provider: 'anthropic', name: 'Anthropic', icon: 'claude', percent: 38, tooltip: 'Anthropic: 38% used' },
        { provider: 'google', name: 'Google', icon: 'gemini', percent: 15, tooltip: 'Google: 15% used' },
      ],
      onRefreshAccountUsage,
    });
    const strip = bar().querySelector<HTMLElement>('[data-account-usage-strip]')!;
    expect(strip).not.toBeNull();
    expect(strip.textContent).toContain('Used');
    expect(strip.textContent).toContain('38%');
    expect(strip.textContent).toContain('15%');
    expect(strip.querySelector('[data-lab-icon="claude"]')).not.toBeNull();
    expect(strip.querySelector('[data-lab-icon="gemini"]')).not.toBeNull();

    strip.querySelector<HTMLButtonElement>('[data-refresh-account-usage]')!.click();
    expect(onRefreshAccountUsage).toHaveBeenCalledTimes(1);

    // Can also be hidden from the status bar right-click menu
    rightClick(bar());
    chooseMenuItem('toggle-account-usage');
    expect(bar().querySelector('[data-account-usage-strip]')).toBeNull();
    expect(props.hiddenItems).toEqual(['account-usage']);

    // Where nothing reports its usage, the bar says nothing about it.
    props.hiddenItems = [];
    flushSync();
    expect(bar().querySelector('[data-account-usage-strip]')).not.toBeNull();
    props.accountUsage = [];
    flushSync();
    expect(bar().querySelector('[data-account-usage-strip]')).toBeNull();
  });
});

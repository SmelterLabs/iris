// @vitest-environment jsdom
import { flushSync, mount, unmount, type ComponentProps } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { readAccountUsage, summarizeAccountUsage } from '../accountUsage';
import { previewAccountUsage } from '../preview/fixtures';
import StatusBar from './StatusBar.svelte';

vi.mock('../gpuStatus', async (importOriginal) => ({
  ...await importOriginal<typeof import('../gpuStatus')>(),
  getHostGpus: vi.fn(async () => []),
}));

// The bar measures its width, which jsdom cannot.
vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });

let component: ReturnType<typeof mount> | undefined;
afterEach(async () => {
  if (component) await unmount(component);
  component = undefined;
  document.body.innerHTML = '';
});

function open(overrides: Partial<ComponentProps<typeof StatusBar>> = {}) {
  component = mount(StatusBar, {
    target: document.body,
    props: {
      density: 'comfortable', sessionActive: false, metrics: null, lastUsage: null, sessionModel: null,
      liveRate: null, lastRate: null, streaming: false, appVersion: '1.0.0', buildSha: 'abc', buildDate: '',
      deployStatus: null, deployCheckedAtMs: null, onOpenUpdate: () => {}, showAccountUsage: true,
      accountUsage: summarizeAccountUsage(readAccountUsage(previewAccountUsage(), [], Date.now())),
      ...overrides,
    },
  });
  flushSync();
}
const provider = (id: string) => document.querySelector<HTMLButtonElement>(`button[data-account-usage-provider="${id}"]`)!;
const dialog = () => document.querySelector<HTMLElement>('[role="dialog"]');
const click = (el: HTMLElement) => { el.click(); flushSync(); };

it('opens the accounts of a provider, swaps to another and closes again', () => {
  open();
  click(provider('anthropic'));
  expect(dialog()?.getAttribute('aria-label')).toBe('Anthropic');
  expect(provider('anthropic').getAttribute('aria-expanded')).toBe('true');
  const accounts = [...dialog()!.querySelectorAll('[data-usage-account]')].map((a) => a.textContent ?? '');
  expect(accounts).toHaveLength(2);
  expect(accounts[0]).toMatch(/Main.*In use.*Current session.*38%.*Resets .*Current week.*55%/s);
  expect(accounts[1]).toMatch(/Spare.*Limit reached, resets /s);
  expect(accounts[1]).not.toContain('In use');

  click(provider('openai'));
  expect(document.querySelectorAll('[role="dialog"]')).toHaveLength(1);
  expect(dialog()?.textContent).toContain('84%');
  expect(dialog()?.textContent).not.toContain('In use');

  window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
  flushSync();
  expect(dialog()).toBeNull();
  expect(document.activeElement).toBe(provider('openai'));

  click(provider('openai'));
  click(provider('openai'));
  expect(dialog()).toBeNull();
});

it('lists the accounts on the Status page', () => {
  open({ asPage: true });
  expect(document.querySelectorAll('[data-usage-account]')).toHaveLength(3);
});

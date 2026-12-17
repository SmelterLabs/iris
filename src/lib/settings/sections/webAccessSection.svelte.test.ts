// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { WebAccessInfo } from '../webAccess';

const transport = vi.hoisted(() => ({ invokeCommand: vi.fn() }));
vi.mock('../../transport', () => transport);

import { describeWebAccess, parsePort } from '../webAccess';
import WebAccessSection from './WebAccessSection.svelte';

const OFF: WebAccessInfo = { enabled: false, port: 8760, status: { state: 'off' } };
const ON: WebAccessInfo = { enabled: true, port: 8760, status: { state: 'on', port: 8760 } };

let mounted: ReturnType<typeof mount> | null = null;
/** What the next `set_web_access` answers: a value, or an error to reject with. */
let answer: WebAccessInfo | Error = ON;
let release: (() => void) | null = null;

beforeEach(() => {
  answer = ON;
  release = null;
  transport.invokeCommand.mockReset();
  transport.invokeCommand.mockImplementation(async (command: string) => {
    if (command === 'get_web_access') return OFF;
    if (release === null) await new Promise<void>((resolve) => (release = resolve));
    if (answer instanceof Error) throw answer.message;
    return answer;
  });
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

async function render() {
  mounted = mount(WebAccessSection, { target: document.body, props: {} });
  await settle();
}

async function finish() {
  release?.();
  await settle();
  release = null;
}

const toggle = () => document.querySelector<HTMLButtonElement>('[data-web-access-switch]')!;
const status = () => document.querySelector<HTMLElement>('[data-web-access-status]')!;
const problem = () => document.querySelector<HTMLElement>('[data-web-access-problem]');
const portField = () => document.querySelector<HTMLInputElement>('#settings-web-access-port')!;
const setCalls = () =>
  transport.invokeCommand.mock.calls.filter(([command]) => command === 'set_web_access');

async function typePort(text: string) {
  portField().value = text;
  portField().dispatchEvent(new Event('input', { bubbles: true }));
  portField().dispatchEvent(new FocusEvent('blur'));
  await settle();
}

describe('Settings → Web and mobile access', () => {
  it('starts off, and says so in plain words', async () => {
    await render();
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(toggle().textContent?.trim()).toBe('Off');
    expect(status().dataset.webAccessStatus).toBe('off');
    expect(status().textContent).toContain('Iris can be used only in this window.');
    expect(document.querySelector('[data-web-access-address]')).toBeNull();
    expect(portField().value).toBe('8760');
  });

  it('turns on, shows what it is doing meanwhile, then shows the address', async () => {
    await render();
    toggle().click();
    await settle();
    expect(setCalls()).toEqual([['set_web_access', { enabled: true, port: null }]]);
    expect(status().textContent).toContain('Turning on…');
    expect(toggle().disabled).toBe(true);

    await finish();
    expect(toggle().getAttribute('aria-checked')).toBe('true');
    expect(toggle().disabled).toBe(false);
    expect(status().dataset.webAccessStatus).toBe('on');
    expect(document.querySelector('[data-web-access-address]')?.textContent?.trim()).toBe(
      'http://127.0.0.1:8760',
    );
  });

  it('turns off again', async () => {
    await render();
    toggle().click();
    await finish();
    answer = OFF;
    toggle().click();
    await settle();
    expect(status().textContent).toContain('Turning off…');
    await finish();
    expect(setCalls().at(-1)).toEqual(['set_web_access', { enabled: false, port: null }]);
    expect(status().dataset.webAccessStatus).toBe('off');
  });

  it('shows the reason when the server could not start, with the switch still on', async () => {
    answer = {
      enabled: true,
      port: 8760,
      status: { state: 'failed', reason: 'Iris could not use any port from 8760 to 8769 on this computer.' },
    };
    await render();
    toggle().click();
    await finish();
    expect(status().dataset.webAccessStatus).toBe('error');
    expect(status().textContent).toContain('Could not turn on');
    expect(status().textContent).toContain('from 8760 to 8769');
    expect(toggle().getAttribute('aria-checked')).toBe('true');
  });

  it('says when another port is in use instead of the chosen one', async () => {
    answer = { enabled: true, port: 8760, status: { state: 'on', port: 8762 } };
    await render();
    toggle().click();
    await finish();
    expect(status().textContent).toContain('Port 8760 is in use by another app, so Iris is using 8762.');
    expect(document.querySelector('[data-web-access-address]')?.textContent?.trim()).toBe(
      'http://127.0.0.1:8762',
    );
  });

  it('shows a refused change and keeps what was there', async () => {
    answer = new Error('Could not save the setting.');
    await render();
    toggle().click();
    await finish();
    expect(problem()?.textContent).toBe('Could not save the setting.');
    expect(toggle().getAttribute('aria-checked')).toBe('false');
    expect(status().dataset.webAccessStatus).toBe('off');
  });

  it('saves a new port, and refuses one that is not a usable number without asking', async () => {
    await render();
    for (const bad of ['', 'abc', '80', '70000', '87.6', '-8760']) {
      await typePort(bad);
      expect(problem()?.textContent, bad).toBe('Choose a port number from 1024 to 65535.');
    }
    expect(setCalls()).toEqual([]);

    await typePort('8760');
    expect(problem()).toBeNull();
    expect(setCalls()).toEqual([]);

    answer = { enabled: false, port: 9100, status: { state: 'off' } };
    await typePort(' 9100 ');
    expect(setCalls()).toEqual([['set_web_access', { enabled: false, port: 9100 }]]);
    await finish();
    expect(portField().value).toBe('9100');
    expect(problem()).toBeNull();
  });
});

describe('web access helpers', () => {
  it('reads only whole port numbers a person may choose', () => {
    expect(parsePort('1024')).toBe(1024);
    expect(parsePort(' 65535 ')).toBe(65535);
    for (const bad of ['1023', '65536', '0', '', ' ', '8e3', '0x2238', '8760.0', '123456']) {
      expect(parsePort(bad), bad).toBeNull();
    }
  });

  it('describes a server that is still starting', () => {
    expect(describeWebAccess({ enabled: true, port: 8760, status: { state: 'starting' } })).toEqual({
      tone: 'busy',
      headline: 'Turning on…',
      detail: '',
      address: null,
    });
  });
});

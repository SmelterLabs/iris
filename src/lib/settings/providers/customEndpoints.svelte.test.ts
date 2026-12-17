// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetPreviewBackendForTest, handlePreviewCommand } from '../../preview/backend';
import type { CustomEndpointRequest } from '../../types';
import CustomEndpoints from './CustomEndpoints.svelte';

const customEndpoints = vi.hoisted(() => vi.fn());
vi.mock('../../ipc', () => ({ customEndpoints }));

let component: ReturnType<typeof mount> | undefined;
let root: HTMLDivElement;

async function settle() {
  for (let i = 0; i < 3; i++) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function button(label: string) {
  return [...root.querySelectorAll('button')].find((b) =>
    (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label,
  )!;
}

function fill(input: HTMLInputElement, value: string) {
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  flushSync();
}

beforeEach(() => {
  _resetPreviewBackendForTest();
  customEndpoints.mockReset();
  customEndpoints.mockImplementation((agentId: string, request: CustomEndpointRequest) =>
    handlePreviewCommand('custom_endpoints', { agentId, request }));
  root = document.createElement('div');
  document.body.appendChild(root);
});

afterEach(() => {
  if (component) unmount(component);
  root.remove();
});

describe('custom endpoint settings', () => {
  it('discovers a loaded model, saves an offline model, edits it and confirms deletion', async () => {
    const changed = vi.fn(async () => {});
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-alpha', onChanged: changed } });
    await settle();
    expect(root.textContent).toContain('Local demo');
    expect(root.textContent).toContain('Offline demo');
    button('Add endpoint').click();
    await settle();
    const inputs = root.querySelectorAll('input');
    fill(inputs[0], 'Manual');
    fill(inputs[1], 'http://127.0.0.1:8080/v1');
    button('Test / Discover').click();
    await settle();
    expect(inputs[2].value).toBe('demo/loaded');
    fill(inputs[1], 'http://127.0.0.1:8090/v1');
    button('Test / Discover').click();
    await settle();
    expect(root.textContent).toContain('No models discovered');
    fill(inputs[2], 'demo/manual');
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    expect(changed).toHaveBeenCalledWith('agent-alpha');
    button('Edit Manual').click();
    await settle();
    fill(root.querySelectorAll('input')[2], 'demo/edited');
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    button('Delete Manual').click();
    await settle();
    expect(root.textContent).toContain('Delete endpoint?');
    button('Delete').click();
    await settle();
    expect(button('Edit Manual')).toBeUndefined();
    expect(changed).toHaveBeenCalledTimes(3);
  });

  it('explains that an older bridge cannot manage endpoints', async () => {
    customEndpoints.mockResolvedValue({ bridgeAvailable: false, writable: false, endpoints: [], models: [] });
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-alpha', onChanged: async () => {} } });
    await settle();
    expect(root.textContent).toContain('requires a newer iris-gateway-bridge');
    expect(button('Add endpoint').disabled).toBe(true);
  });
});

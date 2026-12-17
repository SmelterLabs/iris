// @vitest-environment jsdom
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { _resetPreviewBackendForTest, handlePreviewCommand } from '../../preview/backend';
import type { CustomEndpointRequest } from '../../types';
import type { LocalModelList } from '../../localModels';
import CustomEndpoints from './CustomEndpoints.svelte';

const customEndpoints = vi.hoisted(() => vi.fn());
vi.mock('../../ipc', () => ({ customEndpoints }));
vi.mock('../../transport', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../transport')>(),
  invokeCommand: (command: string, args: Record<string, unknown>) => handlePreviewCommand(command, args),
}));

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

  it('stores local executable arguments separately and can remove management without deleting the endpoint', async () => {
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-alpha', onChanged: async () => {} } });
    await settle();
    button('Local commands for Offline demo').click();
    await settle();
    const inputs = root.querySelectorAll('input');
    fill(inputs[0], '/preview/launcher');
    fill(inputs[1], '["model with spaces", "literal;argument"]');
    fill(inputs[2], '');
    fill(inputs[4], 'demo-gpu');
    fill(inputs[5], '9010');
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    const listing = () => handlePreviewCommand('local_model_runtime', { agentId: 'agent-alpha', request: { action: 'list' } }) as Promise<LocalModelList>;
    expect((await listing()).entries.find((entry) => entry.binding.endpointId === 'custom:offline-demo')?.settings).toEqual({
      start: { executable: '/preview/launcher', args: ['model with spaces', 'literal;argument'] },
      stop: null, group: 'demo-gpu', conflictPort: 9010,
    });
    button('Local commands for Offline demo').click();
    await settle();
    button('Remove local commands').click();
    await settle();
    expect((await listing()).entries.some((entry) => entry.binding.endpointId === 'custom:offline-demo')).toBe(false);
    expect(button('Edit Offline demo')).toBeDefined();
  });

  it('offers no local command editor for a remote profile', async () => {
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-gamma', onChanged: async () => {} } });
    await settle();
    expect(button('Local commands for Local demo')).toBeUndefined();
    expect(button('Edit Local demo')).toBeDefined();
  });

  it('quick-fills a local runtime preset and runs discovery automatically', async () => {
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-alpha', onChanged: async () => {} } });
    await settle();
    button('Add endpoint').click();
    await settle();
    button('llama.cpp').click();
    await settle();
    const inputs = root.querySelectorAll('input');
    expect(inputs[0].value).toBe('llama.cpp');
    expect(inputs[1].value).toBe('http://127.0.0.1:8080/v1');
    expect(inputs[2].value).toBe('demo/loaded');
  });

  it('accepts plain command-line arguments and pre-fills the default GPU group', async () => {
    component = mount(CustomEndpoints, { target: root, props: { agentId: 'agent-alpha', onChanged: async () => {} } });
    await settle();
    button('Local commands for Offline demo').click();
    await settle();
    button('Remove local commands').click();
    await settle();
    button('Local commands for Offline demo').click();
    await settle();
    const inputs = root.querySelectorAll('input');
    expect(inputs[4].value).toBe('default');
    fill(inputs[0], '/preview/launcher');
    fill(inputs[1], '--model "path with spaces/demo.gguf" --port 8090');
    root.querySelector('form')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await settle();
    const listing = () => handlePreviewCommand('local_model_runtime', { agentId: 'agent-alpha', request: { action: 'list' } }) as Promise<LocalModelList>;
    expect((await listing()).entries.find((entry) => entry.binding.endpointId === 'custom:offline-demo')?.settings).toEqual({
      start: { executable: '/preview/launcher', args: ['--model', 'path with spaces/demo.gguf', '--port', '8090'] },
      stop: null, group: 'default', conflictPort: null,
    });
    button('Local commands for Offline demo').click();
    await settle();
    expect(root.querySelectorAll('input')[1].value).toBe('--model "path with spaces/demo.gguf" --port 8090');
  });
});

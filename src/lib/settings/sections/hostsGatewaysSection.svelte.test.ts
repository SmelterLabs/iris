// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import type { HostView, WorkspaceSnapshot } from '../workspace';

const ipc = vi.hoisted(() => ({
  getHostsHealth: vi.fn(async () => []),
  getSessionLinks: vi.fn(async () => []),
}));
vi.mock('../../ipc', () => ipc);
vi.mock('../../components/FolderChooser.svelte', () => ({ default: () => {} }));
const commands = vi.hoisted(() => ({
  clearHostToken: vi.fn(),
  createHost: vi.fn(),
  getWorkspace: vi.fn(),
  listenConfigChanged: vi.fn(),
  removeHost: vi.fn(),
  setHostToken: vi.fn(),
  testHostConnection: vi.fn(),
  updateHost: vi.fn(),
}));
vi.mock('../workspaceIpc', () => commands);

import HostsGatewaysSection from './HostsGatewaysSection.svelte';

const HOST: HostView = {
  id: 'host-remote',
  name: 'Remote',
  baseUrl: 'https://gw.example.test:8642',
  hermesHome: null,
  gatewayRestartCommand: null,
  gatewayRestartTimeoutSecs: null,
  sessionConnection: 'auto',
  isLocal: false,
  tokenSet: true,
  tokenEnvVar: null,
  tokenError: null,
};
const NEW_ADDRESS = 'https://other.example.test:8642';

let mounted: ReturnType<typeof mount> | null = null;
let onConfigChanged: (() => void) | null = null;

function snapshot(host: Partial<HostView> = {}): WorkspaceSnapshot {
  return { hosts: [{ ...HOST, ...host }], agents: [], projects: [] };
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function button(label: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

async function type(id: string, value: string) {
  const input = document.getElementById(id) as HTMLInputElement;
  input.value = value;
  input.dispatchEvent(new Event('input', { bubbles: true }));
  await settle();
}

async function openEdit(host: Partial<HostView> = {}) {
  commands.getWorkspace.mockResolvedValue(snapshot(host));
  mounted = mount(HostsGatewaysSection, { target: document.body, props: {} as never });
  await settle();
  button('Edit')!.click();
  await settle();
}

beforeEach(() => {
  for (const command of Object.values(commands)) command.mockReset();
  commands.listenConfigChanged.mockImplementation(async (handler: () => void) => {
    onConfigChanged = handler;
    return () => {};
  });
  commands.updateHost.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS, tokenSet: false }));
  commands.setHostToken.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS }));
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
});

describe('the token of a host whose address is edited', () => {
  it('is replaced in place while the address stays the same', async () => {
    await openEdit();
    await type('host-host-remote-url', 'https://GW.example.test:8642/');
    expect(button('Replace')).toBeDefined();
    expect(button('Clear')).toBeDefined();
    expect(document.body.textContent).not.toContain('only for the saved address');
  });

  it('is announced as deleted, and cannot be sent to the old address by mistake', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    expect(document.body.textContent).toContain('only for the saved address');
    // Replace acts at once, on the address the host still has.
    expect(button('Replace')).toBeUndefined();
    expect(button('Clear')).toBeUndefined();
  });

  it('is saved with the new address, after it', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    await type('host-host-remote-token', 'made-up-token');
    button('Save host')!.click();
    await settle();
    expect(commands.updateHost.mock.calls[0][1].baseUrl).toBe(NEW_ADDRESS);
    expect(commands.setHostToken.mock.calls).toEqual([['host-remote', 'made-up-token', NEW_ADDRESS]]);
    expect(commands.updateHost.mock.invocationCallOrder[0]).toBeLessThan(
      commands.setHostToken.mock.invocationCallOrder[0],
    );
    expect(button('Save host')).toBeUndefined();
  });

  it('is not saved when the address is refused, and its own failure is shown', async () => {
    await openEdit();
    await type('host-host-remote-url', NEW_ADDRESS);
    await type('host-host-remote-token', 'made-up-token');
    commands.updateHost.mockRejectedValueOnce({ message: 'Not saved.', fields: [] });
    button('Save host')!.click();
    await settle();
    expect(commands.setHostToken).not.toHaveBeenCalled();
    expect(document.body.textContent).toContain('Not saved.');
    // The typed token is still there: a second try must not save the host without it.
    expect((document.getElementById('host-host-remote-token') as HTMLInputElement).value).toBe('made-up-token');

    commands.setHostToken.mockRejectedValueOnce({ message: 'The store is locked.', fields: [] });
    button('Save host')!.click();
    await settle();
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('The store is locked.');
    // The address is saved, so the token can now be set on its own.
    expect(button('Set')).toBeDefined();
  });

  it('is not saved for an address another device gave the host meanwhile', async () => {
    await openEdit();
    await type('host-host-remote-token', 'made-up-token');
    expect(button('Replace')).toBeDefined();
    commands.getWorkspace.mockResolvedValue(snapshot({ baseUrl: NEW_ADDRESS, tokenSet: true }));
    onConfigChanged!();
    await settle();
    expect(button('Replace')).toBeUndefined();
    expect(document.body.textContent).toContain('only for the saved address');
  });

  it('can be entered for a host that read it from an environment variable', async () => {
    await openEdit({ tokenEnvVar: 'IRIS_GATEWAY_TOKEN' });
    expect(document.getElementById('host-host-remote-token')).toBeNull();
    await type('host-host-remote-url', NEW_ADDRESS);
    expect(document.getElementById('host-host-remote-token')).not.toBeNull();
    expect(document.body.textContent).toContain('does not get the token from');
  });
});

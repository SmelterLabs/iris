// @vitest-environment jsdom
/** Settings → Accounts on a phone: the order of the accounts is changed with buttons. */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AccountsSection from './AccountsSection.svelte';

const ipc = vi.hoisted(() => ({
  getAccountPool: vi.fn(),
  getModelOptions: vi.fn(),
  renameAccountPoolCredential: vi.fn(),
  reorderAccountPoolCredentials: vi.fn(),
  resetAccountPoolCooldowns: vi.fn(),
  setAccountPoolPriority: vi.fn(),
}));
vi.mock('../../ipc', () => ipc);

const pool = (ids: string[]) => ({
  provider: 'anthropic',
  name: 'Anthropic',
  accounts: ids.map((id, index) => ({ id, label: `Account ${id}`, priority: index + 1, active: index === 0 })),
});

let component: Record<string, unknown> | null = null;
async function render() {
  ipc.getAccountPool.mockResolvedValue({
    bridgeAvailable: true,
    agentId: 'agent-alpha',
    hostName: 'Local Host',
    providers: [pool(['a', 'b', 'c'])],
  });
  const config = {
    hosts: [{ id: 'host-local', name: 'Local Host' }],
    agents: [{ id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha' }],
    projects: [],
  };
  component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);
  await vi.waitFor(() => expect(order()).toEqual(['a', 'b', 'c']));
}

const order = () =>
  [...document.querySelectorAll<HTMLElement>('[data-account-row-id]')].map((row) => row.dataset.accountRowId);
const move = (label: string) => document.querySelector<HTMLButtonElement>(`[aria-label="${label}"]`);

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

beforeEach(() => setWidth(390));
afterEach(() => {
  if (component) void unmount(component);
  component = null;
  document.body.innerHTML = '';
  setWidth(1024);
  vi.clearAllMocks();
});

describe('the order of accounts on a phone', () => {
  it('moves an account by one place and saves the new order', async () => {
    await render();
    ipc.reorderAccountPoolCredentials.mockResolvedValue(pool(['b', 'a', 'c']));
    move('Move down: Account a')!.click();
    expect(ipc.reorderAccountPoolCredentials).toHaveBeenCalledExactlyOnceWith(
      'anthropic',
      ['b', 'a', 'c'],
      'agent-alpha',
    );
    await vi.waitFor(() => expect(order()).toEqual(['b', 'a', 'c']));
  });

  it('cannot move the first account up or the last one down', async () => {
    await render();
    expect(move('Move up: Account a')!.disabled).toBe(true);
    expect(move('Move down: Account c')!.disabled).toBe(true);
    expect(move('Move up: Account c')!.disabled).toBe(false);
  });

  it('keeps the drag handle, and no buttons, on a desktop', async () => {
    setWidth(1280);
    await render();
    expect(move('Move down: Account a')).toBeNull();
  });
});

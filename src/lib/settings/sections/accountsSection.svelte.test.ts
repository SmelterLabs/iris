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

beforeEach(() => {
  setWidth(390);
  ipc.getModelOptions.mockResolvedValue({ providers: [] });
});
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

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeSnapshot(agentId: string, hostName: string, ids: string[], bridgeAvailable = true) {
  return {
    bridgeAvailable,
    agentId,
    hostName,
    providers: bridgeAvailable ? [pool(ids)] : [],
  };
}

function hostCard(hostId: string): HTMLElement | null {
  return document.querySelector<HTMLElement>(`[data-account-host-id="${hostId}"]`);
}

function refreshButton(): HTMLButtonElement {
  const btn = [...document.querySelectorAll<HTMLButtonElement>('button')].find(
    (el) => el.textContent?.trim() === 'Refresh',
  );
  if (!btn) throw new Error('Refresh button not found');
  return btn;
}

describe('progressive per-host account loading', () => {
  beforeEach(() => setWidth(1280));

  it('renders and allows interacting with healthy hosts while another host stays unresolved', async () => {
    const hung = deferred<ReturnType<typeof makeSnapshot>>();
    const settled = { count: 0 };
    ipc.getAccountPool.mockImplementation((agentId: string) => {
      if (agentId === 'agent-hung') return hung.promise;
      settled.count += 1;
      const idx = agentId.replace('agent-', '');
      return Promise.resolve(makeSnapshot(agentId, `Host ${idx}`, [`${idx}-1`, `${idx}-2`]));
    });

    const config = {
      hosts: [
        { id: 'host-0', name: 'Host 0' },
        { id: 'host-1', name: 'Host 1' },
        { id: 'host-2', name: 'Host 2' },
        { id: 'host-hung', name: 'Hung Host' },
      ],
      agents: [
        { id: 'agent-0', hostId: 'host-0', profile: null, name: 'Agent 0' },
        { id: 'agent-1', hostId: 'host-1', profile: null, name: 'Agent 1' },
        { id: 'agent-2', hostId: 'host-2', profile: null, name: 'Agent 2' },
        { id: 'agent-hung', hostId: 'host-hung', profile: null, name: 'Agent Hung' },
      ],
      projects: [],
    };

    component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);

    // Count-based win invariant: 3 of 4 hosts settled renders all 6 healthy rows with 0 hung resolutions.
    await vi.waitFor(() => expect(order()).toEqual(['0-1', '0-2', '1-1', '1-2', '2-1', '2-2']));
    expect(settled.count).toBe(3);
    expect(hostCard('host-hung')!.textContent).toContain('Loading pooled accounts…');
    expect(hostCard('host-0')!.textContent).not.toContain('Loading pooled accounts…');
    expect(refreshButton().disabled).toBe(false);

    // Healthy host is immediately interactive while host-hung is still pending.
    ipc.setAccountPoolPriority.mockResolvedValue({
      provider: 'anthropic',
      name: 'Anthropic',
      accounts: [
        { id: '0-2', label: 'Account 0-2', priority: 0, active: true, status: 'ready' },
        { id: '0-1', label: 'Account 0-1', priority: 1, active: false, status: 'ready' },
      ],
    });
    const useNow = [...hostCard('host-0')!.querySelectorAll<HTMLButtonElement>('button')].find(
      (b) => b.textContent?.trim() === 'Use now',
    );
    expect(useNow).toBeTruthy();
    useNow!.click();
    await vi.waitFor(() =>
      expect(ipc.setAccountPoolPriority).toHaveBeenCalledWith('anthropic', '0-2', 'agent-0'),
    );
    await vi.waitFor(() =>
      expect(
        [...hostCard('host-0')!.querySelectorAll<HTMLElement>('[data-account-row-id]')].map(
          (el) => el.dataset.accountRowId,
        ),
      ).toEqual(['0-2', '0-1']),
    );

    // Later timeout on the hung host shows its own error without disturbing healthy hosts.
    hung.reject(new Error('request timed out'));
    await vi.waitFor(() =>
      expect(hostCard('host-hung')!.querySelector('[role="alert"]')?.textContent).toContain(
        'request timed out',
      ),
    );
    expect(
      [...hostCard('host-0')!.querySelectorAll<HTMLElement>('[data-account-row-id]')].map(
        (el) => el.dataset.accountRowId,
      ),
    ).toEqual(['0-2', '0-1']);
    expect(hostCard('host-1')!.querySelector('[role="alert"]')).toBeNull();
  });

  it('keeps bridge-absent fallback working independently of a hung host', async () => {
    const hung = deferred<ReturnType<typeof makeSnapshot>>();
    ipc.getAccountPool.mockImplementation((agentId: string) => {
      if (agentId === 'agent-hung') return hung.promise;
      return Promise.resolve(makeSnapshot(agentId, 'Legacy Host', [], false));
    });
    ipc.getModelOptions.mockResolvedValue({
      providers: [{ slug: 'anthropic', name: 'Anthropic', authenticated: true, isUserDefined: false }],
    });

    const config = {
      hosts: [
        { id: 'host-legacy', name: 'Legacy Host' },
        { id: 'host-hung', name: 'Hung Host' },
      ],
      agents: [
        { id: 'agent-legacy', hostId: 'host-legacy', profile: null, name: 'Legacy' },
        { id: 'agent-hung', hostId: 'host-hung', profile: null, name: 'Hung' },
      ],
      projects: [],
    };

    component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);
    await vi.waitFor(() =>
      expect(hostCard('host-legacy')!.textContent).toContain('Connected providers on Legacy Host (1)'),
    );
    expect(hostCard('host-hung')!.textContent).toContain('Loading pooled accounts…');
  });

  it('drops stale responses when Refresh starts a new generation', async () => {
    const gen1Slow = deferred<ReturnType<typeof makeSnapshot>>();
    const gen2Slow = deferred<ReturnType<typeof makeSnapshot>>();
    let callCount = 0;
    ipc.getAccountPool.mockImplementation((agentId: string) => {
      if (agentId === 'agent-fast') {
        callCount += 1;
        const suffix = callCount === 1 ? 'v1' : 'v2';
        return Promise.resolve(makeSnapshot(agentId, 'Fast Host', [`fast-${suffix}-1`, `fast-${suffix}-2`]));
      }
      return callCount <= 1 ? gen1Slow.promise : gen2Slow.promise;
    });

    const config = {
      hosts: [
        { id: 'host-fast', name: 'Fast Host' },
        { id: 'host-slow', name: 'Slow Host' },
      ],
      agents: [
        { id: 'agent-fast', hostId: 'host-fast', profile: null, name: 'Fast' },
        { id: 'agent-slow', hostId: 'host-slow', profile: null, name: 'Slow' },
      ],
      projects: [],
    };

    component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);
    await vi.waitFor(() => expect(order()).toEqual(['fast-v1-1', 'fast-v1-2']));

    // Click Refresh while gen1Slow is still pending.
    refreshButton().click();
    await vi.waitFor(() => expect(order()).toEqual(['fast-v2-1', 'fast-v2-2']));

    // Resolve gen2Slow cleanly, then settle gen1Slow with a stale error and verify no leak.
    gen2Slow.resolve(makeSnapshot('agent-slow', 'Slow Host', ['slow-v2-1', 'slow-v2-2']));
    await vi.waitFor(() =>
      expect(order()).toEqual(['fast-v2-1', 'fast-v2-2', 'slow-v2-1', 'slow-v2-2']),
    );

    gen1Slow.reject(new Error('stale generation failure'));
    await Promise.resolve();
    await Promise.resolve();
    flushSync();

    expect(hostCard('host-slow')!.querySelector('[role="alert"]')).toBeNull();
    expect(order()).toEqual(['fast-v2-1', 'fast-v2-2', 'slow-v2-1', 'slow-v2-2']);
  });

  it('ignores late responses after unmount and when hosts change', async () => {
    const pendingA = deferred<ReturnType<typeof makeSnapshot>>();
    const pendingB = deferred<ReturnType<typeof makeSnapshot>>();
    ipc.getAccountPool.mockImplementation((agentId: string) => {
      if (agentId === 'agent-a') return pendingA.promise;
      if (agentId === 'agent-b') return pendingB.promise;
      return Promise.resolve(makeSnapshot(agentId, 'Host C', ['c-1', 'c-2']));
    });

    const props = $state({
      config: {
        hosts: [
          { id: 'host-a', name: 'Host A' },
          { id: 'host-b', name: 'Host B' },
        ],
        agents: [
          { id: 'agent-a', hostId: 'host-a', profile: null, name: 'A' },
          { id: 'agent-b', hostId: 'host-b', profile: null, name: 'B' },
        ],
        projects: [],
      },
    });

    component = mount(AccountsSection as never, { target: document.body, props } as never);
    await vi.waitFor(() => expect(ipc.getAccountPool).toHaveBeenCalledTimes(2));

    // Swap configured hosts while host-a and host-b are still pending.
    props.config = {
      hosts: [{ id: 'host-c', name: 'Host C' }],
      agents: [{ id: 'agent-c', hostId: 'host-c', profile: null, name: 'C' }],
      projects: [],
    };
    flushSync();
    await vi.waitFor(() => expect(order()).toEqual(['c-1', 'c-2']));

    // Late settlement from removed hosts must not affect Host C or throw.
    pendingA.resolve(makeSnapshot('agent-a', 'Host A', ['a-1', 'a-2']));
    pendingB.reject(new Error('removed host failed'));
    await Promise.resolve();
    await Promise.resolve();
    flushSync();
    expect(order()).toEqual(['c-1', 'c-2']);
    expect(document.querySelector('[role="alert"]')).toBeNull();

    // Unmount mid-refresh and ensure late rejection produces no errors.
    const afterUnmount = deferred<ReturnType<typeof makeSnapshot>>();
    ipc.getAccountPool.mockReturnValueOnce(afterUnmount.promise);
    refreshButton().click();
    const mounted = component;
    component = null;
    void unmount(mounted!);
    afterUnmount.reject(new Error('late after unmount'));
    await Promise.resolve();
    await Promise.resolve();
  });

  it('renders per-host errors cleanly when all hosts are unreachable and recovers on Refresh', async () => {
    ipc.getAccountPool
      .mockRejectedValueOnce(new Error('connection refused host 0'))
      .mockRejectedValueOnce(new Error('connection refused host 1'));

    const config = {
      hosts: [
        { id: 'host-0', name: 'Host 0' },
        { id: 'host-1', name: 'Host 1' },
      ],
      agents: [
        { id: 'agent-0', hostId: 'host-0', profile: null, name: 'Agent 0' },
        { id: 'agent-1', hostId: 'host-1', profile: null, name: 'Agent 1' },
      ],
      projects: [],
    };

    component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);
    await vi.waitFor(() => expect(document.querySelectorAll('[role="alert"]').length).toBe(2));
    expect(hostCard('host-0')!.textContent).toContain('connection refused host 0');
    expect(hostCard('host-1')!.textContent).toContain('connection refused host 1');

    // Recovery on Refresh.
    ipc.getAccountPool.mockImplementation((agentId: string) =>
      Promise.resolve(makeSnapshot(agentId, agentId, [`${agentId}-1`, `${agentId}-2`])),
    );
    refreshButton().click();
    await vi.waitFor(() =>
      expect(order()).toEqual(['agent-0-1', 'agent-0-2', 'agent-1-1', 'agent-1-2']),
    );
    expect(document.querySelectorAll('[role="alert"]').length).toBe(0);
  });
});

describe('which sign-ins a host shows', () => {
  const config = {
    hosts: [{ id: 'host-local', name: 'Local Host' }],
    agents: [{ id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha' }],
    projects: [],
  };
  const account = (id: string, label: string, authType: string, extra = {}) => ({
    id, label, authType, priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 0, ...extra,
  });
  function show(providers: unknown[], options: unknown[] = []) {
    setWidth(1280);
    ipc.getAccountPool.mockResolvedValue({
      bridgeAvailable: true, agentId: 'agent-alpha', hostName: 'Local Host', providers,
    });
    ipc.getModelOptions.mockResolvedValue({ providers: options });
    component = mount(AccountsSection as never, { target: document.body, props: { config } } as never);
  }
  const claude = { slug: 'claude-cli', name: 'Claude plan', authenticated: true, authType: 'external_process' };

  it('lists a single sign-in openly and folds API keys and environment tokens away', async () => {
    show([
      { provider: 'openai-codex', name: 'ChatGPT', accounts: [account('a', 'alex@example.com', 'oauth')] },
      { provider: 'deepseek', name: 'DeepSeek', accounts: [account('b', 'DEEPSEEK_API_KEY', 'api_key')] },
      { provider: 'anthropic', name: 'Anthropic', accounts: [account('c', 'EXAMPLE_OAUTH_TOKEN', 'oauth')] },
    ]);
    await vi.waitFor(() => expect(order()).toEqual(['a']));
    expect(document.querySelector('details')!.textContent).toContain('API keys (2)');
    expect(document.querySelector('[title="Drag to reorder priority"]')).toBeNull();
  });

  it('shows a login kept on the host, once, and only when it is signed in', async () => {
    show([], [claude, { ...claude, slug: 'other-cli', authenticated: false }]);
    await vi.waitFor(() => expect(document.querySelector('[data-account-outside-pool="claude-cli"]')).not.toBeNull());
    expect(document.querySelectorAll('[data-account-outside-pool]')).toHaveLength(1);
    expect(document.body.textContent).not.toContain('No accounts are signed in');
  });

  it('does not repeat a login that is already in the pool', async () => {
    show([{ provider: 'claude-cli', name: 'Claude plan', accounts: [account('a', 'alex@example.com', 'oauth')] }], [claude]);
    await vi.waitFor(() => expect(order()).toEqual(['a']));
    await vi.waitFor(() => expect(document.body.textContent).not.toContain('Refreshing'));
    expect(document.querySelector('[data-account-outside-pool]')).toBeNull();
  });

  it('calls a dead login signed out and does not let it be used first', async () => {
    show([{
      provider: 'openai-codex', name: 'ChatGPT', accounts: [
        account('a', 'alex@example.com', 'oauth'),
        account('b', 'sam@example.com', 'oauth', { priority: 1, active: false, status: 'error', statusDetail: 'dead (401)' }),
      ],
    }]);
    await vi.waitFor(() => expect(order()).toEqual(['a', 'b']));
    const row = document.querySelector<HTMLElement>('[data-account-row-id="b"]')!;
    expect(row.textContent).toContain('Signed out on this host');
    expect(row.textContent).not.toContain('dead');
    const use = [...row.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'Use now')!;
    expect(use.disabled).toBe(true);
  });

  it('does not call a signed-out login active', async () => {
    show([{ provider: 'openai-codex', name: 'ChatGPT', accounts: [
      account('a', 'alex@example.com', 'oauth', { status: 'error', statusDetail: 'dead' }),
    ] }]);
    await vi.waitFor(() => expect(order()).toEqual(['a']));
    expect(document.querySelector('[data-account-row-id="a"]')!.textContent).not.toContain('Active');
  });
});

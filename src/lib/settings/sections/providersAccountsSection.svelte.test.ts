// @vitest-environment jsdom
/**
 * Settings → Providers & accounts: joined view of providers, credential-pool accounts,
 * and local/custom endpoints per gateway & profile, including rate-limited accounts,
 * missing bridge, old bridge, offline gateway, phone reorder controls, and key handling.
 */
import { flushSync, mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  AccountPoolSnapshot,
  CustomEndpointReply,
  ModelOptionsResponse,
  ProviderAccountPool,
  ProviderAuthSnapshot,
} from '../../types';
import ProvidersAccountsSection from './ProvidersAccountsSection.svelte';

const ipc = vi.hoisted(() => ({
  getAccountPool: vi.fn(),
  getModelOptions: vi.fn(),
  getProviderAuth: vi.fn(),
  refreshModelOptions: vi.fn(),
  renameAccountPoolCredential: vi.fn(),
  reorderAccountPoolCredentials: vi.fn(),
  resetAccountPoolCooldowns: vi.fn(),
  setAccountPoolPriority: vi.fn(),
  startProviderLogin: vi.fn(),
  pollProviderLogin: vi.fn(),
  cancelProviderLogin: vi.fn(),
  setProviderApiKey: vi.fn(),
  openExternalUrl: vi.fn(),
  customEndpoints: vi.fn(),
}));
vi.mock('../../ipc', () => ipc);

const localRuntime = vi.hoisted(() => ({
  localModelRuntime: vi.fn(),
}));
vi.mock('../../localModels', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../localModels')>()),
  localModelRuntime: localRuntime.localModelRuntime,
}));

const BASE_CONFIG = {
  hosts: [
    { id: 'host-local', name: 'Local Gateway' },
    { id: 'host-remote', name: 'Studio Server' },
  ],
  agents: [
    { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha' },
    { id: 'agent-research', hostId: 'host-local', profile: 'research', name: 'Research' },
    { id: 'agent-beta', hostId: 'host-remote', profile: null, name: 'Beta' },
  ],
  projects: [],
};

function makePool(
  accounts: ProviderAccountPool['accounts'] = [
    { id: 'acct-1', label: 'Team account', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 12 },
    { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 1, active: false, status: 'cooldown', statusDetail: 'Rate limited; ready in 12 minutes', requestCount: 4 },
  ],
): ProviderAccountPool {
  return { provider: 'anthropic', name: 'Anthropic', accounts };
}

function makeOptions(): ModelOptionsResponse {
  return {
    model: 'claude-fable-5-2',
    provider: 'anthropic',
    providers: [
      { slug: 'anthropic', name: 'Anthropic', isCurrent: true, isUserDefined: false, authenticated: true, models: ['claude-fable-5-2', 'claude-opus-5-5'], featuredModels: [] },
      { slug: 'openai', name: 'OpenAI', isCurrent: false, isUserDefined: false, authenticated: true, authType: 'api_key', keyEnv: 'OPENAI_API_KEY', models: ['gpt-6'], featuredModels: [] },
      { slug: 'xai', name: 'xAI', isCurrent: false, isUserDefined: false, authenticated: false, authType: 'api_key', keyEnv: 'XAI_API_KEY', models: [], featuredModels: [] },
      { slug: 'custom:local-demo', name: 'Local demo', isCurrent: false, isUserDefined: true, authenticated: true, apiUrl: 'http://127.0.0.1:8080/v1', models: ['demo/loaded'], featuredModels: [] },
    ],
  };
}

function makeAuth(patch: Partial<ProviderAuthSnapshot> = {}): ProviderAuthSnapshot {
  return {
    bridgeAvailable: true,
    deviceLogin: true,
    apiKeyWrite: true,
    providers: [
      {
        id: 'anthropic',
        name: 'Anthropic',
        authType: 'oauth_device_code',
        flow: 'device_code',
        accountCard: true,
        keyEnv: null,
        cliCommand: 'hermes auth add anthropic',
        docsUrl: null,
        canDeviceLogin: true,
        canSetApiKey: false,
        loggedIn: true,
        sourceLabel: 'Team account',
        expiresAt: null,
        hasRefreshToken: true,
        error: null,
      },
      {
        id: 'openai',
        name: 'OpenAI',
        authType: 'api_key',
        flow: 'api_key',
        accountCard: false,
        keyEnv: 'OPENAI_API_KEY',
        cliCommand: 'hermes auth add openai --type api-key',
        docsUrl: null,
        canDeviceLogin: false,
        canSetApiKey: true,
        loggedIn: true,
        sourceLabel: 'OPENAI_API_KEY',
        expiresAt: null,
        hasRefreshToken: null,
        error: null,
      },
      {
        id: 'xai',
        name: 'xAI',
        authType: 'api_key',
        flow: 'api_key',
        accountCard: false,
        keyEnv: 'XAI_API_KEY',
        cliCommand: 'hermes auth add xai --type api-key',
        docsUrl: null,
        canDeviceLogin: false,
        canSetApiKey: true,
        loggedIn: false,
        sourceLabel: null,
        expiresAt: null,
        hasRefreshToken: null,
        error: null,
      },
    ],
    ...patch,
  };
}

function makePoolSnapshot(agentId = 'agent-alpha', hostName = 'Local Gateway', patch: Partial<AccountPoolSnapshot> = {}): AccountPoolSnapshot {
  return {
    bridgeAvailable: true,
    agentId,
    hostName,
    providers: [makePool()],
    ...patch,
  };
}

function makeEndpoints(patch: Partial<CustomEndpointReply> = {}): CustomEndpointReply {
  return {
    bridgeAvailable: true,
    writable: true,
    endpoints: [
      { id: 'custom:local-demo', name: 'Local demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/loaded' },
    ],
    models: [],
    ...patch,
  };
}

let mounted: Record<string, unknown> | null = null;

function setWidth(width: number) {
  Object.defineProperty(window, 'innerWidth', { configurable: true, value: width });
  window.dispatchEvent(new Event('resize'));
  flushSync();
}

async function settle() {
  for (let i = 0; i < 6; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
    flushSync();
  }
}

function mountPage(config = BASE_CONFIG) {
  mounted = mount(ProvidersAccountsSection as never, {
    target: document.body,
    props: { config },
  } as never);
  flushSync();
}

function button(label: string, scope: ParentNode = document): HTMLButtonElement | undefined {
  return [...scope.querySelectorAll<HTMLButtonElement>('button')].find(
    (b) => (b.getAttribute('aria-label') ?? b.textContent?.trim()) === label,
  );
}

const accountOrder = () =>
  [...document.querySelectorAll<HTMLElement>('[data-account-row-id]')].map((r) => r.dataset.accountRowId);

beforeEach(() => {
  setWidth(1280);
  for (const fn of Object.values(ipc)) fn.mockReset();
  localRuntime.localModelRuntime.mockReset();

  ipc.getModelOptions.mockResolvedValue(makeOptions());
  ipc.refreshModelOptions.mockResolvedValue(makeOptions());
  ipc.getProviderAuth.mockResolvedValue(makeAuth());
  ipc.getAccountPool.mockImplementation((agentId: string) =>
    Promise.resolve(makePoolSnapshot(agentId, agentId === 'agent-beta' ? 'Studio Server' : 'Local Gateway')),
  );
  ipc.customEndpoints.mockResolvedValue(makeEndpoints());
  localRuntime.localModelRuntime.mockResolvedValue({ available: true, entries: [] });
});

afterEach(() => {
  if (mounted) void unmount(mounted);
  mounted = null;
  document.body.innerHTML = '';
  setWidth(1024);
  vi.clearAllMocks();
});

describe('Settings → Providers & accounts', () => {
  it('groups Signed in, Local and custom (once), and Not signed in with gateway tabs and profile selector', async () => {
    mountPage();
    await settle();

    // Gateway tabs and agent-profile selector are shown side by side for Local Gateway (which has 2 profiles).
    const gwTabs = document.querySelector('[data-providers-gateway-tabs]')!;
    expect(gwTabs.textContent).toContain('Local Gateway');
    expect(gwTabs.textContent).toContain('Studio Server');
    const profileSelect = document.querySelector<HTMLSelectElement>('[data-providers-profile-select]')!;
    expect(profileSelect).not.toBeNull();
    expect(profileSelect.value).toBe('agent-alpha');

    // Signed in shows Anthropic (with accounts beneath) and OpenAI, never Local demo.
    const signedIn = document.querySelector('[data-providers-signed-in]')!;
    expect(signedIn.textContent).toContain('Anthropic');
    expect(signedIn.textContent).toContain('OpenAI');
    expect(signedIn.textContent).not.toContain('Local demo');
    expect(signedIn.textContent).not.toContain('xAI');

    // Local and custom shows Local demo ONCE.
    const endpoints = document.querySelector('[data-custom-endpoints]')!;
    expect(endpoints.querySelectorAll('[data-endpoint-row="custom:local-demo"]')).toHaveLength(1);
    expect(document.querySelectorAll('[data-provider-row="custom:local-demo"]')).toHaveLength(0);

    // Not signed in shows xAI.
    const notSignedIn = document.querySelector('[data-providers-not-signed-in]')!;
    expect(notSignedIn.textContent).toContain('xAI');

    // First choice / Second choice wording replaces Priority 0; no misleading "Add account" button.
    expect(signedIn.textContent).toContain('First choice');
    expect(signedIn.textContent).toContain('Second choice');
    expect(signedIn.textContent).not.toContain('Priority 0');
    expect(signedIn.textContent).toContain('In use');
    expect(button('Add account')).toBeUndefined();

    // Expanding Anthropic shows Sign in again and the terminal command for adding a second account.
    button('Sign in again', signedIn)!.click();
    flushSync();
    expect(signedIn.textContent).toContain('Add another account in a terminal on Local Gateway');
    expect(signedIn.textContent).toContain('hermes auth add anthropic');

    // Switching to Studio Server hides the profile selector (only 1 agent there) and loads agent-beta.
    button('Studio Server', gwTabs)!.click();
    await settle();
    expect(document.querySelector('[data-providers-profile-select]')).toBeNull();
    expect(ipc.getModelOptions).toHaveBeenCalledWith('agent-beta');
  });

  it('handles a rate-limited account: Try limited accounts again, Use now, Rename, and phone reorder', async () => {
    setWidth(390);
    mountPage();
    await settle();

    // Rate-limited detail and Try limited accounts again button are shown.
    expect(document.body.textContent).toContain('Rate limited; ready in 12 minutes');
    const resetBtn = button('Try limited accounts again')!;
    expect(resetBtn).toBeDefined();

    ipc.resetAccountPoolCooldowns.mockResolvedValue(
      makePool([
        { id: 'acct-1', label: 'Team account', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 12 },
        { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 1, active: false, status: 'ready', statusDetail: null, requestCount: 4 },
      ]),
    );
    resetBtn.click();
    await settle();
    expect(ipc.resetAccountPoolCooldowns).toHaveBeenCalledWith('anthropic', 'agent-alpha');
    expect(button('Try limited accounts again')).toBeUndefined();

    // Use now promotes acct-2 to first choice.
    ipc.setAccountPoolPriority.mockResolvedValue(
      makePool([
        { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 4 },
        { id: 'acct-1', label: 'Team account', authType: 'oauth', priority: 1, active: false, status: 'ready', statusDetail: null, requestCount: 12 },
      ]),
    );
    button('Use now')!.click();
    await settle();
    expect(ipc.setAccountPoolPriority).toHaveBeenCalledWith('anthropic', 'acct-2', 'agent-alpha');
    expect(accountOrder()).toEqual(['acct-2', 'acct-1']);

    // Phone ↑/↓ buttons reorder and respect bounds.
    expect(button('Move up: Backup account')!.disabled).toBe(true);
    expect(button('Move down: Team account')!.disabled).toBe(true);
    ipc.reorderAccountPoolCredentials.mockResolvedValue(
      makePool([
        { id: 'acct-1', label: 'Team account', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 12 },
        { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 1, active: false, status: 'ready', statusDetail: null, requestCount: 4 },
      ]),
    );
    button('Move down: Backup account')!.click();
    await settle();
    expect(ipc.reorderAccountPoolCredentials).toHaveBeenCalledWith('anthropic', ['acct-1', 'acct-2'], 'agent-alpha');
    expect(accountOrder()).toEqual(['acct-1', 'acct-2']);

    // Rename saves cleanly.
    ipc.renameAccountPoolCredential.mockResolvedValue(
      makePool([
        { id: 'acct-1', label: 'Primary team', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 12 },
        { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 1, active: false, status: 'ready', statusDetail: null, requestCount: 4 },
      ]),
    );
    const firstRow = document.querySelector('[data-account-row-id="acct-1"]')!;
    button('Rename', firstRow)!.click();
    flushSync();
    const input = firstRow.querySelector<HTMLInputElement>('input[aria-label="Account name"]')!;
    input.value = 'Primary team';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();
    button('Save', firstRow)!.click();
    await settle();
    expect(ipc.renameAccountPoolCredential).toHaveBeenCalledWith('anthropic', 'acct-1', 'Primary team', 'agent-alpha');
    expect(firstRow.textContent).toContain('Primary team');
  });

  it('reorders accounts with keyboard ArrowDown on desktop drag handle', async () => {
    setWidth(1280);
    mountPage();
    await settle();
    expect(button('Move down: Team account')).toBeUndefined();
    const handle = button('Reorder Team account')!;
    expect(handle).toBeDefined();

    ipc.reorderAccountPoolCredentials.mockResolvedValue(
      makePool([
        { id: 'acct-2', label: 'Backup account', authType: 'oauth', priority: 0, active: true, status: 'ready', statusDetail: null, requestCount: 4 },
        { id: 'acct-1', label: 'Team account', authType: 'oauth', priority: 1, active: false, status: 'ready', statusDetail: null, requestCount: 12 },
      ]),
    );
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true, cancelable: true }));
    await settle();
    expect(ipc.reorderAccountPoolCredentials).toHaveBeenCalledWith('anthropic', ['acct-2', 'acct-1'], 'agent-alpha');
    expect(accountOrder()).toEqual(['acct-2', 'acct-1']);
  });

  it('handles a gateway with no bridge: shows setup notice, read-only custom endpoints once, and terminal commands', async () => {
    ipc.getProviderAuth.mockResolvedValue({
      bridgeAvailable: false,
      deviceLogin: false,
      apiKeyWrite: false,
      providers: [],
    });
    ipc.getAccountPool.mockResolvedValue({
      bridgeAvailable: false,
      agentId: 'agent-alpha',
      hostName: 'Local Gateway',
      providers: [],
    });
    ipc.customEndpoints.mockResolvedValue({
      bridgeAvailable: false,
      writable: false,
      endpoints: [],
      models: [],
    });

    mountPage();
    await settle();

    expect(document.querySelector('[data-providers-bridge-notice]')?.textContent).toContain('iris-gateway-bridge');
    expect(button('Copy setup note')).toBeDefined();
    // Custom endpoint still appears once under Local and custom (from model catalog fallback), never in Signed in.
    expect(document.querySelector('[data-providers-signed-in]')?.textContent).not.toContain('Local demo');
    expect(document.querySelector('[data-custom-endpoints]')?.textContent).toContain('Local demo');
    expect(document.querySelector('[data-custom-endpoints]')?.textContent).toContain('requires a newer iris-gateway-bridge');
  });

  it('handles an old bridge with limited capabilities without offering unsupported actions', async () => {
    ipc.getProviderAuth.mockResolvedValue(
      makeAuth({
        bridgeAvailable: true,
        deviceLogin: false,
        apiKeyWrite: false,
        providers: makeAuth().providers.map((p) => ({
          ...p,
          canDeviceLogin: false,
          canSetApiKey: false,
        })),
      }),
    );

    mountPage();
    await settle();

    expect(document.body.textContent).toContain('does not support signing in or storing API keys from Iris');
    const xaiRow = document.querySelector('[data-provider-row="xai"]')!;
    button('Sign in', xaiRow)!.click();
    flushSync();
    expect(xaiRow.querySelector('input[type="password"]')).toBeNull();
    expect(xaiRow.textContent).toContain('hermes auth add xai --type api-key');
  });

  it('handles an offline gateway cleanly while allowing another gateway tab to work', async () => {
    ipc.getModelOptions.mockImplementation((agentId: string) => {
      if (agentId === 'agent-alpha') return Promise.reject(new Error('connection refused'));
      return Promise.resolve(makeOptions());
    });

    mountPage();
    await settle();

    expect(document.querySelector('[role="alert"]')?.textContent).toContain('Local Gateway did not answer.');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('connection refused');
    expect(button('Try again')).toBeDefined();

    // Switching to Studio Server loads cleanly without the error from Local Gateway.
    const gwTabs = document.querySelector('[data-providers-gateway-tabs]')!;
    button('Studio Server', gwTabs)!.click();
    await settle();
    expect(document.querySelector('[role="alert"]')).toBeNull();
    expect(document.querySelector('[data-providers-signed-in]')?.textContent).toContain('Anthropic');
  });

  it('never leaks an API key back into the page and clears the input on submit', async () => {
    const SECRET = 'sk-test-never-display-this-secret-987654';
    ipc.setProviderApiKey.mockResolvedValue('XAI_API_KEY');

    mountPage();
    await settle();

    const xaiRow = document.querySelector('[data-provider-row="xai"]')!;
    button('Add API key', xaiRow)!.click();
    flushSync();

    const input = xaiRow.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(input.value).toBe('');
    input.value = SECRET;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    flushSync();

    button('Send to gateway', xaiRow)!.click();
    await settle();

    expect(ipc.setProviderApiKey).toHaveBeenCalledWith('agent-alpha', 'xai', SECRET);
    expect(input.value).toBe('');
    expect(document.body.innerHTML).not.toContain(SECRET);
    expect(xaiRow.textContent).toContain('The gateway stored the key as XAI_API_KEY. Iris did not keep it.');
  });
});

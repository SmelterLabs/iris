import { describe, expect, it } from 'vitest';
import type {
  AgentConfig,
  ModelOptionsResponse,
  ModelProviderOption,
  ProviderAuthRow,
  ProviderAuthSnapshot,
} from '../types';
import {
  buildProviderViews,
  defaultAgentForHost,
  describeExpiry,
  fallbackCommand,
  isLoginFinished,
  isProminent,
  loginStatusMessage,
  parseExpiry,
  summarizeProviders,
} from './providerAuth';

const NOW = Date.parse('2026-06-01T12:00:00Z');
const ctx = { profile: null, now: NOW };

function option(slug: string, patch: Partial<ModelProviderOption> = {}): ModelProviderOption {
  return {
    slug,
    name: slug.replace('provider-', 'Provider '),
    isCurrent: false,
    isUserDefined: false,
    authenticated: null,
    models: [],
    featuredModels: [],
    ...patch,
  };
}

function row(id: string, patch: Partial<ProviderAuthRow> = {}): ProviderAuthRow {
  return {
    id,
    name: id,
    authType: 'api_key',
    flow: 'api_key',
    accountCard: false,
    keyEnv: null,
    cliCommand: null,
    docsUrl: null,
    canDeviceLogin: false,
    canSetApiKey: false,
    loggedIn: null,
    sourceLabel: null,
    expiresAt: null,
    hasRefreshToken: null,
    error: null,
    ...patch,
  };
}

function catalog(providers: ModelProviderOption[]): ModelOptionsResponse {
  return { model: 'alpha-large', provider: 'provider-alpha', providers };
}

function bridge(providers: ProviderAuthRow[], patch: Partial<ProviderAuthSnapshot> = {}): ProviderAuthSnapshot {
  return { bridgeAvailable: true, deviceLogin: true, apiKeyWrite: true, providers, ...patch };
}

const NO_BRIDGE: ProviderAuthSnapshot = {
  bridgeAvailable: false,
  deviceLogin: false,
  apiKeyWrite: false,
  providers: [],
};

function byId(views: ReturnType<typeof buildProviderViews>) {
  return Object.fromEntries(views.map((view) => [view.id, view]));
}

describe('buildProviderViews without the bridge plugin', () => {
  const options = catalog([
    option('provider-alpha', { authenticated: true, isCurrent: true, models: ['alpha-large', 'alpha-small'] }),
    option('provider-beta', {
      authenticated: false,
      authType: 'api_key',
      keyEnv: 'PROVIDER_BETA_API_KEY',
      warning: 'paste PROVIDER_BETA_API_KEY to activate',
    }),
    option('provider-gamma', { authenticated: false, authType: 'oauth_device_code' }),
    option('provider-delta', { authenticated: null }),
    option('provider-local', { isUserDefined: true, authenticated: null, featuredModels: ['local-one'] }),
  ]);
  const views = byId(buildProviderViews(options, NO_BRIDGE, ctx));

  it('derives status from the model catalog alone', () => {
    expect(views['provider-alpha'].state).toBe('signed_in');
    expect(views['provider-beta'].state).toBe('signed_out');
    expect(views['provider-delta'].state).toBe('unknown');
    expect(views['provider-local'].state).toBe('signed_in');
  });

  it('never offers a sign-in Iris cannot perform', () => {
    for (const view of Object.values(views)) {
      expect(view.canDeviceLogin).toBe(false);
      expect(view.canSetApiKey).toBe(false);
    }
    expect(views['provider-beta'].capabilityNote).toContain('Status only');
    expect(views['provider-beta'].capabilityNote).toContain('iris-gateway-bridge');
  });

  it('offers the command to run on the host instead', () => {
    expect(views['provider-beta'].command).toBe('hermes auth add provider-beta --type api-key');
    expect(views['provider-gamma'].command).toBe('hermes auth add provider-gamma --type oauth');
    expect(views['provider-delta'].command).toBe('hermes model');
    expect(views['provider-local'].command).toBe('hermes model');
  });

  it('shows the gateway hint for providers that are not connected, and counts models', () => {
    expect(views['provider-beta'].detail).toBe('paste PROVIDER_BETA_API_KEY to activate');
    expect(views['provider-beta'].keyEnv).toBe('PROVIDER_BETA_API_KEY');
    expect(views['provider-alpha'].modelCount).toBe(2);
    expect(views['provider-local'].modelCount).toBe(1);
    expect(views['provider-alpha'].hint).toBeNull();
  });

  it('also works when the bridge request itself failed', () => {
    const fallback = byId(buildProviderViews(options, null, ctx));
    expect(fallback['provider-alpha'].state).toBe('signed_in');
    expect(fallback['provider-beta'].canSetApiKey).toBe(false);
  });
});

describe('buildProviderViews with the bridge plugin', () => {
  const options = catalog([
    option('provider-alpha', { authenticated: true, isCurrent: true, models: ['alpha-large'], totalModels: 40 }),
    option('provider-beta', { authenticated: false }),
    option('provider-gamma', { authenticated: false }),
    option('provider-delta', { authenticated: true, models: ['delta-one'] }),
    option('provider-epsilon', { authenticated: false }),
    option('provider-local', { isUserDefined: true }),
  ]);
  const auth = bridge([
    row('provider-alpha', {
      flow: 'device_code',
      authType: 'oauth_device_code',
      accountCard: true,
      canDeviceLogin: true,
      loggedIn: true,
      sourceLabel: 'Demo account',
      cliCommand: 'hermes auth add provider-alpha',
      expiresAt: '2026-06-01T11:00:00Z',
      hasRefreshToken: true,
    }),
    row('provider-beta', { canSetApiKey: true, keyEnv: 'PROVIDER_BETA_API_KEY', loggedIn: false }),
    row('provider-gamma', { flow: 'external', loggedIn: false, error: 'refresh token rejected', cliCommand: 'hermes auth add provider-gamma' }),
    row('provider-delta', { loggedIn: true, expiresAt: NOW / 1000 - 3600, hasRefreshToken: false }),
    row('provider-epsilon', { flow: 'external', authType: 'external_process', loggedIn: false, cliCommand: 'othercli login' }),
    row('provider-local', { canSetApiKey: true, canDeviceLogin: true }),
    row('provider-card', { name: 'Card Only', flow: 'external', accountCard: true, loggedIn: false, cliCommand: 'othercli setup-token' }),
    row('provider-alias', { loggedIn: true }),
  ]);
  const list = buildProviderViews(options, auth, ctx);
  const views = byId(list);

  it('reports signed in, expired, error and signed out', () => {
    expect(views['provider-alpha'].state).toBe('signed_in'); // lapsed access token, but refreshable
    expect(views['provider-delta'].state).toBe('expired');
    expect(views['provider-gamma'].state).toBe('error');
    expect(views['provider-beta'].state).toBe('signed_out');
  });

  it('carries the account hint, error text and gateway model count', () => {
    expect(views['provider-alpha'].hint).toBe('Demo account');
    expect(views['provider-alpha'].modelCount).toBe(40);
    expect(views['provider-alpha'].expiry).toBeNull();
    expect(views['provider-delta'].expiry).toBe('expired 1 hour ago');
    expect(views['provider-gamma'].detail).toBe('refresh token rejected');
  });

  it('offers exactly the action the gateway supports', () => {
    expect(views['provider-alpha'].canDeviceLogin).toBe(true);
    expect(views['provider-alpha'].capabilityNote).toContain('one-time code');
    expect(views['provider-beta'].canSetApiKey).toBe(true);
    expect(views['provider-beta'].capabilityNote).toContain('PROVIDER_BETA_API_KEY');
    expect(views['provider-epsilon'].canDeviceLogin).toBe(false);
    expect(views['provider-epsilon'].canSetApiKey).toBe(false);
    expect(views['provider-epsilon'].capabilityNote).toContain('only from a terminal');
    expect(views['provider-epsilon'].command).toBe('othercli login');
  });

  it('does not offer sign-in for a custom endpoint even if the gateway row claims it', () => {
    expect(views['provider-local'].canDeviceLogin).toBe(false);
    expect(views['provider-local'].canSetApiKey).toBe(false);
    expect(views['provider-local'].capabilityNote).toContain('custom endpoint');
  });

  it('adds account cards the catalog does not list, but not registry aliases', () => {
    expect(views['provider-card'].name).toBe('Card Only');
    expect(views['provider-card'].modelCount).toBe(0);
    expect(views['provider-alias']).toBeUndefined();
  });

  it('sorts problems first, then signed in, then the rest', () => {
    expect(list.map((view) => view.id)).toEqual([
      'provider-gamma',
      'provider-delta',
      'provider-alpha',
      'provider-local',
      'provider-beta',
      'provider-epsilon',
      'provider-card',
    ]);
    expect(summarizeProviders(list)).toEqual({ total: 7, signedIn: 2, attention: 2 });
    expect(list.filter(isProminent).map((view) => view.id)).toEqual([
      'provider-gamma',
      'provider-delta',
      'provider-alpha',
      'provider-local',
    ]);
  });

  it('trusts the catalog when it serves a provider the account card calls signed out', () => {
    const merged = byId(
      buildProviderViews(
        catalog([option('provider-zeta', { authenticated: true, models: ['zeta-one'] })]),
        bridge([row('provider-zeta', { loggedIn: false, error: 'no account login' })]),
        ctx,
      ),
    );
    expect(merged['provider-zeta'].state).toBe('signed_in');
  });

  it('reports unknown when the gateway could not read a status', () => {
    const merged = byId(
      buildProviderViews(
        catalog([option('provider-eta', { authenticated: null })]),
        bridge([row('provider-eta', { loggedIn: null, error: 'status unavailable: RuntimeError' })]),
        ctx,
      ),
    );
    expect(merged['provider-eta'].state).toBe('unknown');
    expect(merged['provider-eta'].detail).toBe('status unavailable: RuntimeError');
  });

  it('follows reduced gateway capabilities', () => {
    const reduced = byId(
      buildProviderViews(
        options,
        bridge(
          [row('provider-beta', { canSetApiKey: false, keyEnv: 'PROVIDER_BETA_API_KEY', loggedIn: false, cliCommand: 'hermes auth add provider-beta --type api-key' })],
          { apiKeyWrite: false },
        ),
        ctx,
      ),
    );
    expect(reduced['provider-beta'].canSetApiKey).toBe(false);
    expect(reduced['provider-beta'].capabilityNote).toContain('Status only');
    expect(reduced['provider-beta'].command).toBe('hermes auth add provider-beta --type api-key');
  });
});

describe('helpers', () => {
  it('pins fallback commands to a named profile', () => {
    expect(fallbackCommand('provider-beta', 'api_key', false, 'worker')).toBe(
      'hermes -p worker auth add provider-beta --type api-key',
    );
    expect(fallbackCommand('provider-beta', null, false, '  ')).toBe('hermes model');
    const views = buildProviderViews(
      catalog([option('provider-beta', { authenticated: false, authType: 'api_key' })]),
      NO_BRIDGE,
      { profile: 'worker', now: NOW },
    );
    expect(views[0].command).toBe('hermes -p worker auth add provider-beta --type api-key');
  });

  it('parses ISO text and epoch seconds or milliseconds', () => {
    expect(parseExpiry('2026-06-01T12:00:00Z')).toBe(NOW);
    expect(parseExpiry(NOW)).toBe(NOW);
    expect(parseExpiry(NOW / 1000)).toBe(NOW);
    expect(parseExpiry('not a date')).toBeNull();
    expect(parseExpiry(null)).toBeNull();
    expect(parseExpiry(0)).toBeNull();
  });

  it('describes expiry in whole units', () => {
    expect(describeExpiry(NOW + 3 * 86_400_000, NOW)).toBe('expires in 3 days');
    expect(describeExpiry(NOW + 90_000, NOW)).toBe('expires in 2 minutes');
    expect(describeExpiry(NOW - 3_600_000, NOW)).toBe('expired 1 hour ago');
    expect(describeExpiry(null, NOW)).toBeNull();
  });

  it('picks the root profile agent for a host, else the first agent', () => {
    const agent = (id: string, hostId: string, profile: string | null): AgentConfig => ({
      id,
      hostId,
      profile,
      name: id,
      color: '#6366f1',
      defaultProject: null,
    });
    const agents = [
      agent('agent-worker', 'host-local', 'worker'),
      agent('agent-alpha', 'host-local', null),
      agent('agent-remote', 'host-remote', 'ops'),
    ];
    expect(defaultAgentForHost(agents, 'host-local')?.id).toBe('agent-alpha');
    expect(defaultAgentForHost(agents, 'host-remote')?.id).toBe('agent-remote');
    expect(defaultAgentForHost(agents, 'host-none')).toBeNull();
  });

  it('describes each sign-in outcome', () => {
    expect(isLoginFinished('pending')).toBe(false);
    expect(isLoginFinished('approved')).toBe(true);
    const status = (s: Parameters<typeof isLoginFinished>[0], errorMessage: string | null = null) => ({
      status: s,
      errorMessage,
      accountEmail: null,
    });
    expect(loginStatusMessage(status('pending'))).toContain('Waiting');
    expect(loginStatusMessage({ ...status('approved'), accountEmail: 'user@example.com' })).toBe(
      'Signed in as user@example.com.',
    );
    expect(loginStatusMessage(status('expired'))).toContain('expired');
    expect(loginStatusMessage(status('error', 'device-auth failed'))).toBe('device-auth failed');
    expect(loginStatusMessage(status('cancelled'))).toBe('Sign-in cancelled.');
  });
});

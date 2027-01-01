import { describe, expect, it } from 'vitest';
import type { AgentConfig, HostHealthStatus, ProjectConfig } from '../types';
import {
  AGENT_COLOR_PALETTE,
  agentFormFrom,
  agentsOnHost,
  agentsUsingProject,
  baseUrlWarning,
  countLabel,
  describeConnectionTest,
  describeHostBridgePlugin,
  describeHostBridgeUpdateState,
  describeHostHealth,
  effectiveProjectName,
  emptyHostForm,
  hostFormFrom,
  isLocalBaseUrl,
  isRemoteNativeMode,
  isSameAddress,
  isPaletteColor,
  normalizeHexColor,
  parseCommandError,
  profileChoices,
  projectIdForPath,
  reassignConflict,
  remoteNativeHttpsError,
  showsLocalHostFields,
  suggestAgentColor,
  suggestDefaultAgentName,
  toAgentInput,
  toHostInput,
  toProjectInput,
  validateAgentForm,
  validateBaseUrl,
  validateHostForm,
  validateProjectForm,
  type ConnectionTestResult,
  type HostView,
} from './workspace';
import { describeHostSessionLink } from './workspace';

const hostLocal: HostView = {
  id: 'host-local',
  name: 'Host Local',
  baseUrl: 'http://127.0.0.1:8642',
  hermesHome: null,
  gatewayRestartCommand: null,
  gatewayRestartTimeoutSecs: null,
  sessionConnection: 'auto',
  isLocal: true,
  tokenSet: true,
  tokenEnvVar: null,
  tokenError: null,
};

const hostRemote: HostView = {
  ...hostLocal,
  id: 'host-remote',
  name: 'Host Remote',
  baseUrl: 'https://gateway.example.test:8642',
  isLocal: false,
  tokenSet: false,
};

const hosts = [hostLocal, hostRemote];

function agent(overrides: Partial<AgentConfig>): AgentConfig {
  return {
    id: 'agent-alpha',
    hostId: 'host-local',
    profile: null,
    name: 'Agent Alpha',
    color: '#6366f1',
    defaultProject: null,
    ...overrides,
  };
}

const agents: AgentConfig[] = [
  agent({ defaultProject: '/workspace/demo-app' }),
  agent({ id: 'agent-beta', name: 'Agent Beta', profile: 'beta', color: '#5fd39a' }),
  agent({
    id: 'agent-gamma',
    name: 'Agent Gamma',
    hostId: 'host-remote',
    profile: 'beta',
    defaultProject: 'D:\\Work\\Demo-App\\',
  }),
];

const projects: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];

describe('gateway addresses', () => {
  it('recognizes loopback addresses as local', () => {
    expect(isLocalBaseUrl('http://127.0.0.1:8642')).toBe(true);
    expect(isLocalBaseUrl(' http://LOCALHOST:8642/ ')).toBe(true);
    expect(isLocalBaseUrl('http://[::1]:8642')).toBe(true);
    expect(isLocalBaseUrl('https://gateway.example.test')).toBe(false);
    expect(isLocalBaseUrl('http://192.168.10.20:8642')).toBe(false);
    expect(isLocalBaseUrl('not a url')).toBe(false);
  });

  it('accepts http and https addresses', () => {
    expect(validateBaseUrl('http://127.0.0.1:8642')).toBeNull();
    expect(validateBaseUrl('  https://gateway.example.test/hermes/  ')).toBeNull();
  });

  it('rejects addresses a gateway cannot be reached at', () => {
    for (const bad of [
      '',
      '   ',
      '127.0.0.1:8642',
      'localhost:8642',
      'ftp://gateway.example.test',
      'http://user:secret@gateway.example.test',
      'https://gateway.example.test/?a=1',
      'https://gateway.example.test/#top',
    ]) {
      expect(validateBaseUrl(bad), bad).not.toBeNull();
    }
  });

  it('warns about plain http only for non-local addresses', () => {
    expect(baseUrlWarning('http://gateway.example.test:8642')).toContain('plain http');
    expect(baseUrlWarning('http://192.168.10.20:8642')).not.toBeNull();
    expect(baseUrlWarning('http://127.0.0.1:8642')).toBeNull();
    expect(baseUrlWarning('http://localhost:8642')).toBeNull();
    expect(baseUrlWarning('https://gateway.example.test')).toBeNull();
    expect(baseUrlWarning('gateway')).toBeNull();
  });
});

describe('host form', () => {
  it('round-trips a host through the form', () => {
    const view: HostView = {
      ...hostLocal,
      hermesHome: '/workspace/hermes-home',
      gatewayRestartCommand: 'hermes gateway restart',
      gatewayRestartTimeoutSecs: 120,
    };
    expect(toHostInput(hostFormFrom(view))).toEqual({
      name: 'Host Local',
      baseUrl: 'http://127.0.0.1:8642',
      hermesHome: '/workspace/hermes-home',
      gatewayRestartCommand: 'hermes gateway restart',
      gatewayRestartTimeoutSecs: 120,
      sessionConnection: 'auto',
    });
    expect(toHostInput(hostFormFrom({ ...view, sessionConnection: 'api' })).sessionConnection).toBe('api');
    expect(
      toHostInput(hostFormFrom({ ...hostRemote, baseUrl: 'https://gateway.example.test:9120', sessionConnection: 'native' }))
        .sessionConnection,
    ).toBe('native');
  });

  it('requires https:// when a remote host selects Remote Native mode', () => {
    expect(isRemoteNativeMode('https://gateway.example.test:9120', 'native')).toBe(true);
    expect(isRemoteNativeMode('https://gateway.example.test:8642', 'auto')).toBe(false);
    expect(isRemoteNativeMode('http://127.0.0.1:8642', 'native')).toBe(false);

    expect(remoteNativeHttpsError('http://gateway.example.test:9120', 'native')).toContain('https://');
    expect(remoteNativeHttpsError('https://gateway.example.test:9120', 'native')).toBeNull();
    expect(remoteNativeHttpsError('http://gateway.example.test:8642', 'api')).toBeNull();

    const plainRemoteNativeErrors = validateHostForm(
      {
        ...emptyHostForm(),
        name: 'Plain Remote',
        baseUrl: 'http://gateway.example.test:9120',
        sessionConnection: 'native',
      },
      hosts,
      null,
    );
    expect(plainRemoteNativeErrors.baseUrl).toContain('https://');

    const httpsRemoteNativeErrors = validateHostForm(
      {
        ...emptyHostForm(),
        name: 'HTTPS Remote',
        baseUrl: 'https://remote-native.example.test:9120',
        sessionConnection: 'native',
      },
      hosts,
      null,
    );
    expect(httpsRemoteNativeErrors).toEqual({});
  });

  it('shows the fields of a gateway on this computer when one of them is set', () => {
    const remote = { ...emptyHostForm(), baseUrl: 'https://gateway.example.test' };
    expect(showsLocalHostFields(remote)).toBe(false);
    expect(showsLocalHostFields({ ...remote, sessionConnection: 'api' })).toBe(true);
    expect(showsLocalHostFields({ ...emptyHostForm(), baseUrl: 'http://127.0.0.1:8642' })).toBe(true);
  });

  it('says how the conversations of a host are run', () => {
    const agents = [
      { id: 'agent-alpha', hostId: 'host-local' },
      { id: 'agent-beta', hostId: 'host-local' },
    ];
    const link = (
      agentId: string,
      state: 'connected' | 'connecting' | 'idle' | 'refused' | 'unavailable' | 'off',
      detail: string | null = null,
      contractWarning: string | null = null,
    ) => ({
      agentId,
      mode: state === 'off' ? ('api' as const) : ('session' as const),
      state,
      detail,
      refused: state === 'refused',
      contractWarning,
    });
    expect(describeHostSessionLink(hostRemote, agents, [link('agent-alpha', 'connected')])).toBeNull();
    expect(describeHostSessionLink(hostLocal, [], [])).toBeNull();
    expect(describeHostSessionLink(hostLocal, agents, [link('agent-alpha', 'idle'), link('agent-beta', 'idle')])).toEqual({
      text: 'Native connection: ready (1 shared connection for 2 agents)',
      detail: null,
      tone: 'dim',
      contractWarning: null,
    });
    expect(
      describeHostSessionLink(hostLocal, agents, [link('agent-alpha', 'connecting'), link('agent-beta', 'connecting')]),
    ).toEqual({
      text: 'Native connection: connecting… (1 shared connection for 2 agents)',
      detail: null,
      tone: 'dim',
      contractWarning: null,
    });
    expect(
      describeHostSessionLink(hostLocal, agents, [
        link('agent-alpha', 'connected', null, 'Hermes gateway contract version mismatch: Iris expects v1, installed Hermes reports v2.'),
        link('agent-beta', 'connected'),
      ]),
    ).toEqual({
      text: 'Native connection: connected (1 shared connection for 2 agents)',
      detail: null,
      tone: 'ok',
      contractWarning: 'Hermes gateway contract version mismatch: Iris expects v1, installed Hermes reports v2.',
    });
    expect(
      describeHostSessionLink(hostLocal, agents, [
        link('agent-alpha', 'refused', 'Gateway draining (update_paused)'),
        link('agent-beta', 'refused', 'Gateway draining (update_paused)'),
      ]),
    ).toEqual({
      text: 'Native connection: refused by gateway',
      detail: 'Gateway draining (update_paused)',
      tone: 'err',
      contractWarning: null,
    });
    expect(
      describeHostSessionLink(hostLocal, agents, [
        link('agent-alpha', 'unavailable', 'the gateway is not ready'),
        link('agent-beta', 'idle'),
      ]),
    ).toEqual({
      text: 'Native connection: unavailable',
      detail: 'the gateway is not ready Switch this gateway to HTTP API — older mode (:8642) in Edit → Advanced if the gateway does not support native ticket connections.',
      tone: 'warn',
      contractWarning: null,
    });
    expect(
      describeHostSessionLink({ ...hostLocal, sessionConnection: 'api' }, agents, [link('agent-alpha', 'off')]),
    ).toEqual({ text: 'Connection: HTTP API (older mode)', detail: null, tone: 'dim', contractWarning: null });

    // Remote Native hosts surface the same shared native connection status as local native hosts.
    const hostRemoteNative: HostView = {
      ...hostRemote,
      baseUrl: 'https://gateway.example.test:9120',
      sessionConnection: 'native',
    };
    const remoteAgents = [
      { id: 'agent-remote-1', hostId: 'host-remote' },
      { id: 'agent-remote-2', hostId: 'host-remote' },
    ];
    expect(
      describeHostSessionLink(hostRemoteNative, remoteAgents, [
        link('agent-remote-1', 'connected'),
        link('agent-remote-2', 'connected'),
      ]),
    ).toEqual({
      text: 'Native connection: connected (1 shared connection for 2 agents)',
      detail: null,
      tone: 'ok',
      contractWarning: null,
    });
    expect(
      describeHostSessionLink(hostRemoteNative, remoteAgents, [
        link('agent-remote-1', 'unavailable', 'HTTP 404'),
        link('agent-remote-2', 'idle'),
      ]),
    ).toEqual({
      text: 'Native connection: unavailable',
      detail:
        'HTTP 404 Enable webapp.enabled: true on the remote Hermes gateway, or switch this gateway to HTTP API — older mode (:8642) in Edit.',
      tone: 'warn',
      contractWarning: null,
    });
  });

  it('sends empty optional fields as null', () => {
    const form = { ...emptyHostForm(), name: ' Host New ', baseUrl: ' https://new.example.test ' };
    expect(toHostInput(form)).toEqual({
      name: 'Host New',
      baseUrl: 'https://new.example.test',
      hermesHome: null,
      gatewayRestartCommand: null,
      gatewayRestartTimeoutSecs: null,
      sessionConnection: 'auto',
    });
  });

  it('reports each invalid field', () => {
    const errors = validateHostForm(
      { ...emptyHostForm(), baseUrl: 'gateway', gatewayRestartTimeoutSecs: '5' },
      hosts,
      null,
    );
    expect(Object.keys(errors).sort()).toEqual(['baseUrl', 'gatewayRestartTimeoutSecs', 'name']);
    expect(
      validateHostForm(
        { ...emptyHostForm(), name: 'x', baseUrl: 'http://127.0.0.1:1', gatewayRestartTimeoutSecs: '1.5' },
        hosts,
        null,
      ).gatewayRestartTimeoutSecs,
    ).toBeDefined();
    expect(
      validateHostForm(
        { ...emptyHostForm(), name: 'x', baseUrl: 'http://127.0.0.1:1', gatewayRestartTimeoutSecs: '9000' },
        hosts,
        null,
      ).gatewayRestartTimeoutSecs,
    ).toBeDefined();
  });

  it('rejects a name or address another host uses, but not its own', () => {
    const form = { ...emptyHostForm(), name: 'host remote', baseUrl: 'HTTP://127.0.0.1:8642/' };
    expect(validateHostForm(form, hosts, null)).toEqual({
      name: 'Another gateway already uses this name.',
      baseUrl: 'Another gateway already uses this address.',
    });
    expect(validateHostForm(hostFormFrom(hostRemote), hosts, 'host-remote')).toEqual({});
  });

  it('shows local-only fields for a local address or when one is already filled in', () => {
    expect(showsLocalHostFields(hostFormFrom(hostLocal))).toBe(true);
    expect(showsLocalHostFields(hostFormFrom(hostRemote))).toBe(false);
    expect(
      showsLocalHostFields({ ...hostFormFrom(hostRemote), hermesHome: '/workspace/hermes-home' }),
    ).toBe(true);
  });
});

describe('host removal', () => {
  it('lists the agents that reference a host', () => {
    expect(agentsOnHost(agents, 'host-local').map((a) => a.id)).toEqual(['agent-alpha', 'agent-beta']);
    expect(agentsOnHost(agents, 'host-none')).toEqual([]);
  });

  it('detects a move that would put two agents on one profile', () => {
    expect(reassignConflict(agents, 'host-remote', 'host-local')).toContain('Agent Gamma');
    const noClash = agents.filter((a) => a.id !== 'agent-beta');
    expect(reassignConflict(noClash, 'host-remote', 'host-local')).toBeNull();
  });
});

describe('host status wording', () => {
  const base: HostHealthStatus = {
    hostId: 'host-local',
    name: 'Host Local',
    baseUrl: 'http://127.0.0.1:8642',
    online: true,
    status: 'ok',
    version: '1.2.3',
    gatewayState: 'running',
    activeRuns: 0,
    latencyMs: 12,
    hasSecret: true,
    error: null,
  };

  it('describes each live state', () => {
    expect(describeHostHealth(undefined)).toEqual({ tone: 'dim', label: 'Checking…', detail: '' });
    expect(describeHostHealth(base)).toEqual({ tone: 'ok', label: 'Online', detail: '12 ms · v1.2.3' });
    expect(describeHostHealth({ ...base, version: null }).detail).toBe('12 ms');
    expect(describeHostHealth({ ...base, status: 'auth_error' })).toMatchObject({
      tone: 'warn',
      label: 'Gateway key rejected',
    });
    expect(describeHostHealth({ ...base, status: 'degraded' }).label).toBe('Online, degraded');
    expect(describeHostHealth({ ...base, online: false, error: 'connection refused' })).toEqual({
      tone: 'err',
      label: 'Offline',
      detail: 'No answer. Check the address, and that Hermes is running on that computer. (connection refused)',
    });
  });

  it('gives every connection test outcome a distinct heading', () => {
    const result = (outcome: ConnectionTestResult['outcome'], tokenChecked = false) =>
      describeConnectionTest({
        outcome,
        message: '',
        latencyMs: null,
        version: null,
        status: null,
        tokenChecked,
      });
    expect(result('healthy', true)).toEqual({ tone: 'ok', title: 'Healthy' });
    expect(result('healthy', false)).toEqual({ tone: 'ok', title: 'Reachable' });
    expect(result('unreachable')).toEqual({ tone: 'err', title: 'Unreachable' });
    expect(result('token_rejected')).toEqual({ tone: 'err', title: 'Reachable, gateway key rejected' });
    expect(result('token_required').tone).toBe('warn');
    expect(result('degraded').tone).toBe('warn');
    expect(result('not_a_gateway').tone).toBe('err');
    expect(result('invalid_url').tone).toBe('err');
    expect(result('native_ready')).toEqual({ tone: 'ok', title: 'Native connection ready' });
    expect(result('hermes_not_found')).toEqual({ tone: 'err', title: 'Hermes not found' });
    expect(result('gateway_not_running')).toEqual({ tone: 'warn', title: 'Local gateway not running' });
    expect(result('native_unsupported_use_http')).toEqual({ tone: 'warn', title: 'Native mode unsupported' });
    expect(result('refused')).toEqual({ tone: 'err', title: 'Native connection refused' });
  });

  it('suggests clean default agent names for one-click attachment', () => {
    expect(suggestDefaultAgentName(hostLocal, [])).toBe('Primary');
    expect(suggestDefaultAgentName(hostLocal, [agent({ name: 'Primary' })])).toBe('Host Local');
    expect(suggestDefaultAgentName(hostRemote, [])).toBe('Host Remote');
    expect(suggestDefaultAgentName(hostRemote, [agent({ name: 'Host Remote' })])).toBe('Host Remote 2');
  });
});

describe('agent colors', () => {
  it('normalizes hex colors', () => {
    expect(normalizeHexColor('#6366F1')).toBe('#6366f1');
    expect(normalizeHexColor(' #AbC ')).toBe('#aabbcc');
    expect(normalizeHexColor('6366f1')).toBeNull();
    expect(normalizeHexColor('#12345')).toBeNull();
    expect(normalizeHexColor('green')).toBeNull();
  });

  it('knows which colors are in the palette', () => {
    expect(AGENT_COLOR_PALETTE.every((c) => normalizeHexColor(c.value) === c.value)).toBe(true);
    expect(new Set(AGENT_COLOR_PALETTE.map((c) => c.value)).size).toBe(AGENT_COLOR_PALETTE.length);
    expect(isPaletteColor('#6366F1')).toBe(true);
    expect(isPaletteColor('#123456')).toBe(false);
  });

  it('suggests a palette color no agent uses yet', () => {
    expect(suggestAgentColor([])).toBe(AGENT_COLOR_PALETTE[0].value);
    const next = suggestAgentColor(agents);
    expect(agents.map((a) => a.color)).not.toContain(next);
    const all = AGENT_COLOR_PALETTE.map((c) => ({ color: c.value }));
    expect(isPaletteColor(suggestAgentColor(all))).toBe(true);
  });
});

describe('agent form', () => {
  it('round-trips an agent through the form', () => {
    expect(toAgentInput(agentFormFrom(agents[2]))).toEqual({
      name: 'Agent Gamma',
      color: '#6366f1',
      hostId: 'host-remote',
      profile: 'beta',
      defaultProject: 'D:\\Work\\Demo-App\\',
    });
    expect(toAgentInput({ ...agentFormFrom(agents[0]), profile: '  ', defaultProject: ' ' })).toMatchObject({
      profile: null,
      defaultProject: null,
    });
  });

  it('reports each invalid field', () => {
    const errors = validateAgentForm(
      { name: ' ', color: 'green', hostId: 'missing', profile: 'a/b', defaultProject: '' },
      agents,
      hosts,
      null,
    );
    expect(Object.keys(errors).sort()).toEqual(['color', 'hostId', 'name', 'profile']);
  });

  it('refuses a second agent on the same host and profile', () => {
    const rootClash = validateAgentForm(
      { name: 'New', color: '#6366f1', hostId: 'host-local', profile: '', defaultProject: '' },
      agents,
      hosts,
      null,
    );
    expect(rootClash.profile).toContain('Agent Alpha');
    const namedClash = validateAgentForm(
      { name: 'New', color: '#6366f1', hostId: 'host-local', profile: ' beta ', defaultProject: '' },
      agents,
      hosts,
      null,
    );
    expect(namedClash.profile).toContain('Agent Beta');
    // The same profile name on another host is a different agent.
    expect(
      validateAgentForm(
        { name: 'New', color: '#6366f1', hostId: 'host-remote', profile: '', defaultProject: '' },
        agents,
        hosts,
        null,
      ),
    ).toEqual({});
    expect(validateAgentForm(agentFormFrom(agents[1]), agents, hosts, 'agent-beta')).toEqual({});
  });

  it('offers reported profiles together with the ones agents already name', () => {
    expect(profileChoices(['worker', 'Beta'], agents, 'host-local')).toEqual(['Beta', 'worker']);
    expect(profileChoices([], agents, 'host-remote')).toEqual(['beta']);
    expect(profileChoices([], agents, 'host-none')).toEqual([]);
  });

  it('matches a default project path to a configured project', () => {
    expect(projectIdForPath('/workspace/demo-app/', projects)).toBe('demo-app');
    expect(projectIdForPath('/WORKSPACE/Docs-Site', projects)).toBe('docs-site');
    expect(projectIdForPath('/workspace/demo-app/sub', projects)).toBeNull();
    expect(projectIdForPath('', projects)).toBeNull();
    expect(projectIdForPath(null, projects)).toBeNull();
  });
});

describe('project form', () => {
  it('names a project after its folder when no name is typed', () => {
    expect(effectiveProjectName({ name: '', path: '/workspace/demo-app/' })).toBe('demo-app');
    expect(effectiveProjectName({ name: '', path: 'D:\\work\\docs-site' })).toBe('docs-site');
    expect(effectiveProjectName({ name: ' Typed ', path: '/workspace/demo-app' })).toBe('Typed');
    expect(toProjectInput({ name: ' Typed ', path: ' /workspace/x ' })).toEqual({
      name: 'Typed',
      path: '/workspace/x',
      defaultAgentId: null,
    });
    expect(
      toProjectInput({ name: 'Typed', path: '/workspace/x', defaultAgentId: ' agent-alpha ' }).defaultAgentId,
    ).toBe('agent-alpha');
  });

  it('reports an empty path and duplicate folders or names', () => {
    expect(Object.keys(validateProjectForm({ name: '', path: ' ' }, projects, null)).sort()).toEqual([
      'name',
      'path',
    ]);
    expect(validateProjectForm({ name: 'Other', path: '/WORKSPACE/demo-app/' }, projects, null).path).toContain(
      'Demo App',
    );
    expect(validateProjectForm({ name: 'docs site', path: '/workspace/new' }, projects, null).name).toBeDefined();
    expect(validateProjectForm({ name: 'Demo App', path: '/workspace/demo-app' }, projects, 'demo-app')).toEqual({});
  });

  it('finds the agents whose default project is a project folder', () => {
    expect(agentsUsingProject(agents, projects[0]).map((a) => a.id)).toEqual(['agent-alpha']);
    expect(agentsUsingProject(agents, { path: 'd:/work/demo-app' }).map((a) => a.id)).toEqual(['agent-gamma']);
    expect(agentsUsingProject(agents, projects[1])).toEqual([]);
  });
});

describe('command errors', () => {
  it('reads field errors from a settings command rejection', () => {
    expect(
      parseCommandError({
        message: 'Enter a name.',
        fields: [
          { field: 'name', message: 'Enter a name.' },
          { field: 'name', message: 'ignored duplicate' },
          { field: 'baseUrl', message: 'Bad address.' },
        ],
      }),
    ).toEqual({ message: 'Enter a name.', fields: { name: 'Enter a name.', baseUrl: 'Bad address.' } });
  });

  it('falls back to a plain message', () => {
    expect(parseCommandError('disk full')).toEqual({ message: 'disk full', fields: {} });
    expect(parseCommandError(undefined).message).toBe('The change could not be saved.');
    expect(parseCommandError({ fields: 'nope' }).fields).toEqual({});
  });
});

describe('countLabel', () => {
  it('pluralizes', () => {
    expect(countLabel(1, 'agent')).toBe('1 agent');
    expect(countLabel(3, 'agent')).toBe('3 agents');
    expect(countLabel(0, 'agent')).toBe('0 agents');
  });
});

describe('isSameAddress', () => {
  it('sees through spelling, but not through another scheme, host, port or path', () => {
    const saved = 'https://gw.example.test';
    for (const same of ['https://GW.example.test/', 'https://gw.example.test:443', ' https://gw.example.test// ']) {
      expect(isSameAddress(saved, same), same).toBe(true);
    }
    for (const other of [
      'http://gw.example.test',
      'https://gw.example.test:8443',
      'https://gw.example.test/hermes',
      'https://other.example.test',
      'gw.example.test',
      '',
    ]) {
      expect(isSameAddress(saved, other), other).toBe(false);
    }
  });
});

describe('describeHostBridgePlugin', () => {
  function health(overrides: Partial<HostHealthStatus> = {}): HostHealthStatus {
    return {
      hostId: 'host-remote',
      name: 'Studio Server',
      baseUrl: 'https://studio.example.test:8642',
      online: true,
      status: 'ok',
      version: '1.0.0',
      gatewayState: 'running',
      activeRuns: 0,
      latencyMs: 14,
      hasSecret: true,
      error: null,
      issues: [],
      ...overrides,
    };
  }

  it('returns null before the first health answer and unknown for offline/connecting/auth_error hosts', () => {
    expect(describeHostBridgePlugin(undefined)).toBeNull();
    for (const h of [
      health({
        online: false,
        status: 'offline',
        bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0' },
      }),
      health({
        online: true,
        status: 'connecting',
        bridgePlugin: { state: 'behind', version: '0.12.0', expectedVersion: '0.14.0' },
      }),
      health({
        online: true,
        status: 'auth_error',
        bridgePlugin: { state: 'behind', version: '0.12.0', expectedVersion: '0.14.0' },
      }),
    ]) {
      expect(describeHostBridgePlugin(h)).toMatchObject({
        state: 'unknown',
        tone: 'dim',
        text: 'Bridge plugin: unknown',
        detail: null,
        selfUpdateSupported: false,
      });
    }
  });

  it('formats current, not installed, behind, missing version, fingerprint mismatch, and named agents', () => {
    expect(
      describeHostBridgePlugin(
        health({ bridgePlugin: { state: 'current', version: '0.14.0', expectedVersion: '0.14.0' } }),
      ),
    ).toMatchObject({
      state: 'current',
      tone: 'ok',
      text: 'Bridge plugin: v0.14.0 · current',
      detail: null,
    });

    expect(
      describeHostBridgePlugin(
        health({ bridgePlugin: { state: 'not_installed', version: null, expectedVersion: '0.14.0' } }),
      ),
    ).toMatchObject({
      state: 'not_installed',
      tone: 'dim',
      text: 'Bridge plugin: not installed',
      detail: null,
    });

    expect(
      describeHostBridgePlugin(
        health({
          bridgePlugin: {
            state: 'behind',
            version: '0.13.0',
            expectedVersion: '0.14.0',
            behindAgents: ['Juniper'],
            selfUpdateSupported: true,
            agents: [
              { agentId: 'a1', agentName: 'Atlas', profile: null, state: 'current', version: '0.14.0' },
              { agentId: 'a2', agentName: 'Juniper', profile: 'research', state: 'behind', version: '0.13.0' },
            ],
          },
        }),
      ),
    ).toMatchObject({
      state: 'behind',
      tone: 'warn',
      text: 'Bridge plugin: v0.13.0 · behind (Iris carries v0.14.0)',
      detail: 'Behind on Juniper (v0.13.0).',
      selfUpdateSupported: true,
    });

    expect(
      describeHostBridgePlugin(
        health({
          bridgePlugin: {
            state: 'behind',
            version: null,
            expectedVersion: '0.14.0',
            behindAgents: ['Orion'],
          },
        }),
      ),
    ).toMatchObject({
      state: 'behind',
      tone: 'warn',
      text: 'Bridge plugin: older version · behind (Iris carries v0.14.0)',
      detail: 'Behind on Orion.',
      selfUpdateSupported: false,
    });

    expect(
      describeHostBridgePlugin(
        health({
          bridgePlugin: {
            state: 'behind',
            version: '0.14.0',
            expectedVersion: '0.14.0',
            fingerprintMismatch: true,
            behindAgents: ['Atlas'],
            agents: [
              {
                agentId: 'a1',
                agentName: 'Atlas',
                profile: null,
                state: 'behind',
                version: '0.14.0',
                fingerprintMismatch: true,
              },
            ],
          },
        }),
      ),
    ).toMatchObject({
      state: 'behind',
      tone: 'warn',
      text: 'Bridge plugin: v0.14.0 · behind (code differs from this build)',
      detail: 'Behind on Atlas (v0.14.0, code differs).',
    });
  });

  it('describes waiting, updated, and failed_restored self-update job states in plain words', () => {
    expect(describeHostBridgeUpdateState(null)).toBeNull();
    expect(describeHostBridgeUpdateState({ status: 'idle' })).toBeNull();

    expect(
      describeHostBridgeUpdateState({
        status: 'waiting_for_idle',
        liveSessions: 2,
        canInterrupt: true,
        message: 'Waiting for 2 live chats to finish before restarting the gateway…',
      }),
    ).toMatchObject({
      status: 'waiting_for_idle',
      tone: 'warn',
      active: true,
      canInterrupt: true,
      title: 'Waiting for 2 live chats to finish before restarting',
    });

    expect(
      describeHostBridgeUpdateState({
        status: 'updated',
        toVersion: '0.15.0',
        message: 'Updated bridge plugin from v0.14.0 to v0.15.0.',
      }),
    ).toMatchObject({
      status: 'updated',
      tone: 'ok',
      active: false,
      canInterrupt: false,
      title: 'Updated bridge plugin to v0.15.0',
    });

    // Files in place, but the gateway still runs the code from before: not finished.
    const inPlace = { status: 'updated', toVersion: '0.16.0', message: 'Bridge plugin is already up to date (v0.16.0).' };
    expect(describeHostBridgeUpdateState(inPlace, 0, '0.15.1')).toMatchObject({
      tone: 'warn',
      title: 'Restart this gateway to finish updating to v0.16.0',
      detail: 'The new plugin files are in place, but the gateway is still running v0.15.1.',
    });
    expect(describeHostBridgeUpdateState(inPlace, 0, '0.16.0')).toMatchObject({ tone: 'ok' });

    // A result that needs nothing from the user clears after ten minutes; a failure stays.
    const at = (status: string, now: number) =>
      describeHostBridgeUpdateState({ status, updatedAt: 1_000 }, now);
    for (const status of ['updated', 'cancelled']) {
      expect(at(status, 1_600)).not.toBeNull();
      expect(at(status, 1_601)).toBeNull();
    }
    for (const status of ['failed', 'failed_restored', 'waiting_for_idle']) {
      expect(at(status, 900_000)).not.toBeNull();
    }

    expect(
      describeHostBridgeUpdateState({
        status: 'failed_restored',
        fromVersion: '0.14.0',
        toVersion: '0.15.0',
        message: 'Gateway did not come back healthy. The v0.14.0 bridge plugin was restored.',
      }),
    ).toMatchObject({
      status: 'failed_restored',
      tone: 'err',
      active: false,
      canInterrupt: false,
      title: 'Update failed — previous bridge plugin restored',
    });

    expect(
      describeHostBridgeUpdateState({
        status: 'waiting_for_idle',
        backgroundTasks: 2,
        canInterrupt: true,
      }),
    ).toMatchObject({
      status: 'waiting_for_idle',
      tone: 'warn',
      active: true,
      canInterrupt: true,
      title: 'Waiting for 2 background tasks to finish before restarting',
    });

    expect(
      describeHostBridgeUpdateState({
        status: 'waiting_for_idle',
        liveSessions: 1,
        backgroundTasks: 2,
        canInterrupt: true,
      }),
    ).toMatchObject({
      status: 'waiting_for_idle',
      title: 'Waiting for 1 live chat and 2 background tasks to finish before restarting',
    });

    expect(
      describeHostBridgeUpdateState({
        status: 'failed',
        message: 'Update worker stopped and no backup was found.',
      }),
    ).toMatchObject({
      status: 'failed',
      tone: 'err',
      active: false,
      canInterrupt: false,
      canCancel: false,
      title: 'Update failed — manual check needed',
    });

    expect(
      describeHostBridgeUpdateState({
        status: 'cancelled',
        message: 'Bridge plugin update cancelled. The previous bridge plugin was kept.',
      }),
    ).toMatchObject({
      status: 'cancelled',
      tone: 'dim',
      active: false,
      canInterrupt: false,
      canCancel: false,
      title: 'Bridge plugin update cancelled',
    });
  });
});

import type {
  AgentConfig,
  AgentSettings,
  FavoriteModel,
  GatewayToolRoutes,
  HostConfig,
  ModelNotice,
  ModelOptionsResponse,
  NewSessionDefaults,
  ProjectConfig,
} from '../lib/types';

/** Invented roster for the settings sections check. */
export const CHECK_HOSTS: HostConfig[] = [
  { id: 'host-local', name: 'Local Host', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:host-local' },
  { id: 'host-remote', name: 'Remote Host', baseUrl: 'http://127.0.0.1:8643', secretRef: 'iris:host:host-remote' },
];

export const CHECK_AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/workspace/demo-app' },
  { id: 'agent-beta', hostId: 'host-remote', profile: 'beta', name: 'Beta', color: '#10b981', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: 'gamma', name: 'Gamma', color: '#f59e0b', defaultProject: null },
];

export const CHECK_PROJECTS: ProjectConfig[] = [
  { id: 'demo-app', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs-site', name: 'Docs Site', path: '/workspace/docs-site' },
];

export const CHECK_FAVORITES: FavoriteModel[] = [
  { provider: 'provider-alpha', model: 'alpha-large' },
  { provider: 'provider-beta', model: 'beta-one' },
  { provider: 'provider-alpha', model: 'alpha-retired' },
  // The same model through two providers: the list tells them apart.
  { provider: 'anthropic', model: 'claude-fable-5-2' },
  { provider: 'openrouter', model: 'anthropic/claude-fable-5.2' },
];

/** Defaults that all point at things the roster and the gateway no longer have. */
export const CHECK_MISSING_DEFAULTS: NewSessionDefaults = {
  hostId: 'host-removed',
  agentId: 'agent-removed',
  projectId: 'project-removed',
  autoName: true,
  namingModel: null,
};

/**
 * Saved model settings: a global default and chain, one agent with its own values, and
 * settings left behind by an agent that is no longer configured.
 */
export const CHECK_AGENT_SETTINGS: AgentSettings = {
  global: {
    defaultModel: { provider: 'provider-alpha', model: 'alpha-large' },
    fallbackModels: [
      { provider: 'provider-beta', model: 'beta-one' },
      { provider: 'provider-alpha', model: 'alpha-small' },
      { provider: 'provider-alpha', model: 'alpha-retired' },
    ],
    subagentModel: {
      model: { provider: 'provider-alpha', model: 'alpha-small' },
      reasoningEffort: 'low',
    },
    computerUse: {
      enabled: true,
      model: { provider: 'provider-beta', model: 'beta-one' },
      reasoningEffort: 'medium',
      includeBuiltinTools: true,
      mcpServers: [],
      extraTools: [],
      exitTools: [],
      activation: 'second_call',
    },
  },
  agents: [
    {
      hostId: 'host-local',
      agentId: 'agent-alpha',
      defaultModel: null,
      fallbackModels: null,
      subagentModel: null,
      computerUse: {
        enabled: true,
        model: { provider: 'provider-beta', model: 'beta-two' },
        reasoningEffort: 'low',
        includeBuiltinTools: true,
        mcpServers: ['browser-tools', 'desktop-control'],
        extraTools: ['capture_viewport'],
        exitTools: ['release_desktop'],
        activation: 'second_call',
      },
    },
    {
      hostId: 'host-remote',
      agentId: 'agent-beta',
      defaultModel: { provider: 'provider-beta', model: 'beta-two' },
      fallbackModels: [{ provider: 'provider-beta', model: 'beta-one' }],
      subagentModel: null,
      computerUse: null,
    },
    {
      hostId: 'host-remote',
      agentId: 'agent-removed',
      defaultModel: { provider: 'provider-beta', model: 'beta-one' },
      fallbackModels: [],
      subagentModel: null,
      computerUse: {
        enabled: true,
        model: { provider: 'provider-beta', model: 'beta-one' },
        reasoningEffort: 'low',
        includeBuiltinTools: true,
        mcpServers: ['browser-tools'],
        extraTools: [],
        exitTools: [],
        activation: 'immediate',
      },
    },
  ],
};

/** Generic tool-routes responses for the settings check fixture. */
export const CHECK_TOOL_ROUTES: Record<string, GatewayToolRoutes> = {
  'agent-alpha': {
    bridgeAvailable: true,
    supported: true,
    writable: true,
    computerUse: {
      enabled: true,
      provider: 'provider-beta',
      model: 'beta-two',
      reasoningEffort: 'low',
      toolsets: ['browser', 'computer_use'],
      mcpServers: ['browser-tools', 'desktop-control'],
      tools: ['capture_viewport'],
      exitTools: ['release_desktop'],
      minCalls: 2,
      exitAfterNonMatchingRounds: 3,
    },
    availableScopes: {
      toolsets: [
        { name: 'browser', enabled: true },
        { name: 'computer_use', enabled: true },
        { name: 'terminal', enabled: true },
      ],
      mcpServers: [
        { name: 'browser-tools', enabled: true },
        { name: 'desktop-control', enabled: true },
        { name: 'docs-reader', enabled: false },
      ],
    },
  },
  'agent-beta': {
    bridgeAvailable: true,
    supported: false,
    writable: true,
    computerUse: null,
    availableScopes: {
      toolsets: [{ name: 'browser', enabled: true }],
      mcpServers: [{ name: 'remote-browser', enabled: true }],
    },
  },
};

/** Sample chat model notices covering routed, fallback switched, and exhausted states. */
export const CHECK_MODEL_NOTICES: ModelNotice[] = [
  {
    runId: 'check-routed',
    turnId: 'turn-1',
    kind: 'routed',
    tried: [{ provider: 'openrouter', model: 'openai/gpt-6.2-sol' }],
    reason: 'computer_use',
    route: 'computer_use',
    effort: 'medium',
  },
  {
    runId: 'check-switched',
    turnId: 'turn-2',
    kind: 'switched',
    tried: [
      { provider: 'anthropic', model: 'claude-opus-5-5[1m]' },
      { provider: 'openrouter', model: 'google/gemini-4-neon' },
    ],
    reason: 'rate limited',
  },
  {
    // The whole Hermes sentence was recorded as the reason: the line shows only the bracketed part.
    runId: 'check-switched-local',
    turnId: 'turn-3',
    kind: 'switched',
    tried: [
      { provider: 'custom', model: 'local-27b' },
      { provider: 'anthropic', model: 'claude-opus-5-5' },
    ],
    reason:
      '⚠️ Model fallback: local-27b via custom could not respond (request timeout: Connection error.); using claude-opus-5-5 via anthropic.',
  },
  {
    runId: 'check-exhausted',
    turnId: 'turn-4',
    kind: 'exhausted',
    tried: [
      { provider: 'custom', model: 'local-27b' },
      { provider: 'anthropic', model: 'claude-opus-5-5' },
    ],
    reason: 'provider overloaded',
  },
];

/** What each agent's gateway offers; `agent-gamma` is offline and has no entry. */
export const CHECK_MODEL_OPTIONS: Record<string, ModelOptionsResponse> = {
  'agent-alpha': {
    model: 'alpha-large',
    provider: 'provider-alpha',
    providers: [
      {
        slug: 'provider-alpha',
        name: 'Provider Alpha',
        isCurrent: true,
        isUserDefined: false,
        authenticated: true,
        models: ['alpha-large', 'alpha-small', 'alpha-preview'],
        featuredModels: ['alpha-large'],
      },
      {
        slug: 'provider-beta',
        name: 'Provider Beta',
        isCurrent: false,
        isUserDefined: false,
        authenticated: true,
        models: ['beta-one', 'beta-two'],
        featuredModels: [],
      },
      // Real public model ids, so the page also shows lab logos, readable names, a dated
      // build next to an undated one, and a model whose lab is not known.
      {
        slug: 'anthropic',
        name: 'Anthropic',
        isCurrent: false,
        isUserDefined: false,
        authenticated: true,
        models: ['claude-fable-5-2', 'claude-opus-5-5[1m]', 'claude-haiku-4-5', 'claude-haiku-4-5-20251001'],
        featuredModels: [],
      },
      {
        slug: 'openrouter',
        name: 'OpenRouter',
        isCurrent: false,
        isUserDefined: false,
        authenticated: true,
        models: [
          'anthropic/claude-fable-5.2',
          'openai/gpt-6.2-sol',
          'google/gemini-4-neon',
          'x-ai/grok-4.7',
          'deepseek/deepseek-v4-pro',
          'stealth/tinsel-alpha',
        ],
        featuredModels: [],
      },
    ],
  },
  'agent-beta': {
    model: 'beta-one',
    provider: 'provider-beta',
    providers: [
      {
        slug: 'provider-beta',
        name: 'Provider Beta',
        isCurrent: true,
        isUserDefined: false,
        authenticated: true,
        models: ['beta-one', 'beta-two'],
        featuredModels: ['beta-one'],
      },
    ],
  },
};

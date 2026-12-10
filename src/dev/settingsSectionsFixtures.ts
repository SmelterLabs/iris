import type {
  AgentConfig,
  AgentFallbackState,
  AgentSettings,
  FavoriteModel,
  HostConfig,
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

/** Defaults that all point at things the roster no longer has. */
export const CHECK_MISSING_DEFAULTS: NewSessionDefaults = {
  hostId: 'host-removed',
  agentId: 'agent-removed',
  projectId: 'project-removed',
  autoName: true,
  namingModel: null,
};

/**
 * Agent settings that show every state of the section: a default for all agents that the
 * remote host does not offer, one agent with overrides (one of them retired), and the
 * saved settings of an agent that is no longer configured.
 */
export const CHECK_AGENT_SETTINGS: AgentSettings = {
  global: {
    defaultModel: { provider: 'provider-alpha', model: 'alpha-large' },
    fallbackModel: { provider: 'provider-beta', model: 'beta-one' },
  },
  agents: [
    {
      hostId: 'host-remote',
      agentId: 'agent-beta',
      name: 'Beta',
      defaultModel: { provider: 'provider-beta', model: 'beta-retired' },
      fallbackModel: { none: true },
    },
    {
      hostId: 'host-remote',
      agentId: 'agent-removed',
      name: 'Delta',
      defaultModel: { provider: 'provider-beta', model: 'beta-two' },
      fallbackModel: null,
    },
  ],
};

/** Each gateway's own fallback chain; `agent-beta`'s gateway has no bridge plugin. */
export const CHECK_FALLBACKS: Record<string, AgentFallbackState> = {
  'agent-alpha': {
    bridgeAvailable: true,
    canWrite: true,
    managed: false,
    chain: [{ provider: 'provider-alpha', model: 'alpha-small', customRoute: false }],
  },
  'agent-beta': { bridgeAvailable: false, canWrite: false, managed: false, chain: [] },
};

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

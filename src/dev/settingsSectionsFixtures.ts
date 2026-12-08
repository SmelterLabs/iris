import type {
  AgentConfig,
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
];

/** Defaults that all point at things the roster and the gateway no longer have. */
export const CHECK_MISSING_DEFAULTS: NewSessionDefaults = {
  hostId: 'host-removed',
  agentId: 'agent-removed',
  projectId: 'project-removed',
  model: { provider: 'provider-alpha', model: 'alpha-retired' },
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

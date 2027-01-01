import { describe, expect, it, vi } from 'vitest';
import {
  deepLinkCandidateAgentIds,
  matchDeepLinkSession,
  parseBrowserSessionLink,
  resolveDeepLinkTarget,
} from './deepLink';
import type { AgentConfig, SessionSummary } from './types';

const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: null },
  { id: 'agent-beta', hostId: 'host-local', profile: 'work', name: 'Beta', color: '#0ea5e9', defaultProject: null },
  { id: 'agent-gamma', hostId: 'host-remote', profile: null, name: 'Gamma', color: '#f59e0b', defaultProject: null },
];

function makeSession(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Sample',
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'General',
    cwd: null,
    gitBranch: null,
    gitRepoRoot: null,
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 100,
    updatedAt: 200,
    messageCount: 1,
    source: 'api',
    ...overrides,
  };
}

describe('matchDeepLinkSession', () => {
  it('matches by sessionId and disambiguates by agentId, host, and profile', () => {
    const sAlpha = makeSession({ id: 'shared', agentId: 'agent-alpha', hostId: 'host-local' });
    const sBeta = makeSession({ id: 'shared', agentId: 'agent-beta', hostId: 'host-local' });
    const sGamma = makeSession({ id: 'shared', agentId: 'agent-gamma', hostId: 'host-remote' });
    const list = [sAlpha, sBeta, sGamma];

    expect(matchDeepLinkSession(list, { sessionId: 'shared', agentId: 'agent-beta', host: null, profile: null }, AGENTS))
      .toBe(sBeta);
    expect(matchDeepLinkSession(list, { sessionId: 'shared', agentId: null, host: 'HOST-REMOTE', profile: null }, AGENTS))
      .toBe(sGamma);
    expect(matchDeepLinkSession(list, { sessionId: 'shared', agentId: null, host: 'host-local', profile: 'WORK' }, AGENTS))
      .toBe(sBeta);
    expect(matchDeepLinkSession(list, { sessionId: 'shared', agentId: null, host: null, profile: null }, AGENTS))
      .toBe(sAlpha);
  });

  it('does not match a different agent when agentId or host/profile is explicitly qualified', () => {
    const sAlpha = makeSession({ id: 'only-alpha', agentId: 'agent-alpha', hostId: 'host-local' });
    expect(
      matchDeepLinkSession([sAlpha], { sessionId: 'only-alpha', agentId: 'agent-beta', host: null, profile: null }, AGENTS),
    ).toBeNull();
    expect(
      matchDeepLinkSession([sAlpha], { sessionId: 'only-alpha', agentId: null, host: 'host-remote', profile: null }, AGENTS),
    ).toBeNull();
  });
});

describe('deepLinkCandidateAgentIds', () => {
  it('narrows candidates by agentId, host, or profile', () => {
    expect(deepLinkCandidateAgentIds({ sessionId: 's', agentId: 'agent-beta', host: null, profile: null }, AGENTS))
      .toEqual(['agent-beta']);
    expect(deepLinkCandidateAgentIds({ sessionId: 's', agentId: 'unknown', host: null, profile: null }, AGENTS))
      .toEqual([]);
    expect(deepLinkCandidateAgentIds({ sessionId: 's', agentId: null, host: 'host-local', profile: 'work' }, AGENTS))
      .toEqual(['agent-beta']);
    expect(deepLinkCandidateAgentIds({ sessionId: 's', agentId: null, host: null, profile: null }, AGENTS))
      .toEqual(['agent-alpha', 'agent-beta', 'agent-gamma']);
  });
});

describe('resolveDeepLinkTarget', () => {
  it('returns an already-loaded match without refreshing or fetching directly', async () => {
    const loaded = makeSession({ id: 'sess-loaded' });
    const refreshAll = vi.fn(async () => {});
    const fetchSession = vi.fn();

    const res = await resolveDeepLinkTarget(
      { sessionId: 'sess-loaded', agentId: null, host: null, profile: null },
      { getSessions: () => [loaded], agents: AGENTS, refreshAll, fetchSession },
    );

    expect(res).toEqual({ session: loaded, fetchedDirectly: false });
    expect(refreshAll).not.toHaveBeenCalled();
    expect(fetchSession).not.toHaveBeenCalled();
  });

  it('falls back to direct getSession lookup when the session is older than the loaded 100', async () => {
    const oldSession = makeSession({ id: 'sess-old', agentId: 'agent-beta' });
    const refreshAll = vi.fn(async () => {});
    const fetchSession = vi.fn(async (agentId: string, sessionId: string) => {
      if (agentId === 'agent-beta' && sessionId === 'sess-old') return oldSession;
      throw new Error('404 Not Found');
    });

    const res = await resolveDeepLinkTarget(
      { sessionId: 'sess-old', agentId: null, host: 'host-local', profile: null },
      { getSessions: () => [], agents: AGENTS, refreshAll, fetchSession },
    );

    expect(refreshAll).toHaveBeenCalledTimes(1);
    expect(fetchSession).toHaveBeenCalledWith('agent-alpha', 'sess-old');
    expect(fetchSession).toHaveBeenCalledWith('agent-beta', 'sess-old');
    expect(fetchSession).not.toHaveBeenCalledWith('agent-gamma', 'sess-old');
    expect(res).toEqual({ session: oldSession, fetchedDirectly: true });
  });

  it('returns null when the session does not exist on any candidate agent', async () => {
    const refreshAll = vi.fn(async () => {});
    const fetchSession = vi.fn(async () => {
      throw new Error('404');
    });

    const res = await resolveDeepLinkTarget(
      { sessionId: 'sess-missing', agentId: 'agent-alpha', host: null, profile: null },
      { getSessions: () => [], agents: AGENTS, refreshAll, fetchSession },
    );

    expect(res).toEqual({ session: null, fetchedDirectly: false });
  });
});

describe('parseBrowserSessionLink', () => {
  it('parses /session/<id> and query parameters', () => {
    expect(
      parseBrowserSessionLink({
        pathname: '/session/sess-42',
        search: '?agent=agent-beta&host=host-local&profile=work',
      }),
    ).toEqual({
      sessionId: 'sess-42',
      agentId: 'agent-beta',
      host: 'host-local',
      profile: 'work',
    });

    expect(
      parseBrowserSessionLink({
        pathname: '/sessions/sess%20encoded',
        search: '',
      }),
    ).toEqual({
      sessionId: 'sess encoded',
      agentId: null,
      host: null,
      profile: null,
    });
  });

  it('parses ?session=<id> on root or prefixed web paths', () => {
    expect(
      parseBrowserSessionLink({
        pathname: '/',
        search: '?session=sess-9&agent=agent-alpha',
      }),
    ).toEqual({
      sessionId: 'sess-9',
      agentId: 'agent-alpha',
      host: null,
      profile: null,
    });

    expect(
      parseBrowserSessionLink({
        pathname: '/iris/',
        search: '?session=sess-preview',
      }),
    ).toEqual({
      sessionId: 'sess-preview',
      agentId: null,
      host: null,
      profile: null,
    });
  });

  it('returns null when the address does not name a chat', () => {
    expect(parseBrowserSessionLink({ pathname: '/', search: '' })).toBeNull();
    expect(parseBrowserSessionLink({ pathname: '/iris/', search: '' })).toBeNull();
    expect(parseBrowserSessionLink({ pathname: '/pair', search: '' })).toBeNull();
    expect(parseBrowserSessionLink({ pathname: '/session/', search: '' })).toBeNull();
    expect(parseBrowserSessionLink({ pathname: '/', search: '?session=   ' })).toBeNull();
  });
});

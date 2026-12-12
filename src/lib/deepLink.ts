import type { AgentConfig, DeepLinkTarget, SessionSummary } from './types';

function matchesHostAndProfile(
  session: Pick<SessionSummary, 'hostId' | 'agentId'>,
  target: DeepLinkTarget,
  agents: readonly AgentConfig[],
): boolean {
  const ag = agents.find((a) => a.id === session.agentId);
  const hostOk = !target.host || session.hostId.toLowerCase() === target.host.toLowerCase();
  const profOk =
    !target.profile || (ag?.profile ?? 'default').toLowerCase() === target.profile.toLowerCase();
  return hostOk && profOk;
}

/**
 * Find the session named by a deep link in an already-loaded list.
 * Explicit `agentId`, `host`, or `profile` qualifiers are respected so a link never
 * opens a different agent's session when the intended one is outside the loaded window.
 */
export function matchDeepLinkSession(
  list: readonly SessionSummary[],
  target: DeepLinkTarget,
  agents: readonly AgentConfig[],
): SessionSummary | null {
  const byId = list.filter((s) => s.id === target.sessionId);
  if (byId.length === 0) return null;
  if (target.agentId) {
    return byId.find((s) => s.agentId === target.agentId) ?? null;
  }
  if (target.host || target.profile) {
    return byId.find((s) => matchesHostAndProfile(s, target, agents)) ?? null;
  }
  return byId[0];
}

/** Agents to query directly when a deep-linked session is not among the loaded sessions. */
export function deepLinkCandidateAgentIds(
  target: DeepLinkTarget,
  agents: readonly AgentConfig[],
): string[] {
  if (target.agentId) {
    return agents.some((a) => a.id === target.agentId) ? [target.agentId] : [];
  }
  return agents
    .filter((a) => {
      const hostOk = !target.host || a.hostId.toLowerCase() === target.host.toLowerCase();
      const profOk =
        !target.profile || (a.profile ?? 'default').toLowerCase() === target.profile.toLowerCase();
      return hostOk && profOk;
    })
    .map((a) => a.id);
}

export interface DeepLinkResolution {
  session: SessionSummary | null;
  /** True when the session came from a direct single-session lookup outside the loaded list. */
  fetchedDirectly: boolean;
}

/**
 * Resolve a deep link against loaded sessions, then after a refresh, and finally via direct
 * single-session lookup on candidate agents (for sessions older than the 100-session window).
 */
export async function resolveDeepLinkTarget(
  target: DeepLinkTarget,
  deps: {
    getSessions: () => readonly SessionSummary[];
    agents: readonly AgentConfig[];
    refreshAll: () => Promise<void>;
    fetchSession: (agentId: string, sessionId: string) => Promise<SessionSummary>;
  },
): Promise<DeepLinkResolution> {
  const initial = matchDeepLinkSession(deps.getSessions(), target, deps.agents);
  if (initial) return { session: initial, fetchedDirectly: false };

  await deps.refreshAll();
  const refreshed = matchDeepLinkSession(deps.getSessions(), target, deps.agents);
  if (refreshed) return { session: refreshed, fetchedDirectly: false };

  const candidates = deepLinkCandidateAgentIds(target, deps.agents);
  if (candidates.length === 0) return { session: null, fetchedDirectly: false };

  const results = await Promise.allSettled(
    candidates.map((agentId) => deps.fetchSession(agentId, target.sessionId)),
  );
  for (const res of results) {
    if (res.status === 'fulfilled' && res.value && res.value.id === target.sessionId) {
      return { session: res.value, fetchedDirectly: true };
    }
  }
  return { session: null, fetchedDirectly: false };
}

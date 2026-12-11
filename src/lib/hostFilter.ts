/**
 * The host selection of the header (All hosts, or one host) and what the sidebar's agent
 * chips show for it. Plain functions; the components only render the result.
 */
import type { AgentConfig, HostConfig } from './types';

/**
 * The saved host selection as it applies now: a configured host id, or null for All hosts.
 * Anything else (missing, not a string, a host that was removed) is All hosts.
 */
export function parseHostFilter(value: unknown, hosts: readonly Pick<HostConfig, 'id'>[]): string | null {
  return typeof value === 'string' && hosts.some((h) => h.id === value) ? value : null;
}

/** The saved startup agent as an id, or null when none is set (missing, blank, not a string). */
export function parseStartupAgentId(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

/**
 * The host selection and agent chip Iris opens on. The startup agent is selected when it is
 * still configured, and it wins over the saved host selection: a saved host that would hide
 * its chip gives way to All hosts. Without a startup agent, or when it was removed, the
 * saved host applies and no agent is selected.
 */
export function resolveStartupView(
  startupAgentId: string | null,
  hostFilter: string | null,
  agents: readonly Pick<AgentConfig, 'id' | 'hostId'>[],
): { hostFilter: string | null; agentFilter: string | null } {
  const agent = agents.find((a) => a.id === startupAgentId);
  if (!agent) return { hostFilter, agentFilter: null };
  return {
    hostFilter: hostFilter === null || hostFilter === agent.hostId ? hostFilter : null,
    agentFilter: agent.id,
  };
}

/** What clicking a host pill selects: that host, or All hosts when it is already selected. */
export function toggleHostFilter(current: string | null, hostId: string): string | null {
  return current === hostId ? null : hostId;
}

/** The agent chips of one host. */
export interface AgentChipGroup {
  /** Stable key of the group (the host id). */
  key: string;
  /** Name of the host, or null when the agents name a host that is not configured. */
  hostName: string | null;
  agents: AgentConfig[];
}

export interface AgentChipLayout {
  groups: AgentChipGroup[];
  /** Whether each group is introduced by its host name and each chip names its host. */
  showHosts: boolean;
}

/**
 * The agent chips in display order. With one host selected, or only one host configured,
 * that is the agents as configured, with no host shown. In the All hosts view of several
 * hosts the chips are ordered by host, in the order the hosts are configured (the order of
 * the header's host pills), and each host's chips are introduced by its name.
 */
export function layoutAgentChips(
  agents: readonly AgentConfig[],
  hosts: readonly Pick<HostConfig, 'id' | 'name'>[],
  hostFilter: string | null,
): AgentChipLayout {
  if (hostFilter !== null) {
    const host = hosts.find((h) => h.id === hostFilter);
    return {
      groups: [
        {
          key: hostFilter,
          hostName: host?.name ?? null,
          agents: agents.filter((a) => a.hostId === hostFilter),
        },
      ],
      showHosts: false,
    };
  }
  if (hosts.length <= 1) {
    return {
      groups: [{ key: hosts[0]?.id ?? '', hostName: hosts[0]?.name ?? null, agents: [...agents] }],
      showHosts: false,
    };
  }
  const groups: AgentChipGroup[] = [];
  for (const host of hosts) {
    const onHost = agents.filter((a) => a.hostId === host.id);
    if (onHost.length > 0) groups.push({ key: host.id, hostName: host.name, agents: onHost });
  }
  // Agents of a host that is not configured come last, each under its own unnamed group.
  const known = new Set(hosts.map((h) => h.id));
  for (const agent of agents) {
    if (known.has(agent.hostId)) continue;
    const group = groups.find((g) => g.key === agent.hostId);
    if (group) group.agents.push(agent);
    else groups.push({ key: agent.hostId, hostName: null, agents: [agent] });
  }
  return { groups, showHosts: true };
}

/**
 * The agent filter after the host selection changed. All hosts shows every agent. A host
 * keeps the selected agent when that agent is on it, and otherwise selects its first agent,
 * so the filter never names an agent the host does not have.
 */
export function agentFilterForHost(
  agentFilter: string | null,
  hostFilter: string | null,
  agents: readonly AgentConfig[],
): string | null {
  if (hostFilter === null) return null;
  const onHost = agents.filter((a) => a.hostId === hostFilter);
  if (agentFilter !== null && onHost.some((a) => a.id === agentFilter)) return agentFilter;
  return onHost[0]?.id ?? null;
}

/**
 * The agent filter checked against the chips on screen: an agent that has no chip (removed,
 * or moved to a host other than the selected one) is not filtered by any more.
 */
export function validAgentFilter(
  agentFilter: string | null,
  visibleAgents: readonly Pick<AgentConfig, 'id'>[],
): string | null {
  return agentFilter !== null && visibleAgents.some((a) => a.id === agentFilter) ? agentFilter : null;
}

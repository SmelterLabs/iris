/**
 * The host selection of the header (All hosts, or one host) and what the sidebar's agent
 * chips show for it. Plain functions; the components only render the result.
 */
import { moveItem } from './sessions';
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

/** The saved chip order as a list of agent ids: strings only, trimmed, each id once. */
export function parseAgentOrder(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const ids = value
    .filter((id): id is string => typeof id === 'string')
    .map((id) => id.trim())
    .filter((id) => id.length > 0);
  return [...new Set(ids)];
}

/**
 * The agents in the order the user gave their chips. Agents named in `savedOrder` come
 * first, in that order; agents it does not name (added since) follow in configured order;
 * ids that match no agent are ignored. With nothing saved the agents are as configured.
 */
export function applyAgentOrder<T extends Pick<AgentConfig, 'id'>>(
  agents: readonly T[],
  savedOrder: readonly string[],
): T[] {
  if (savedOrder.length === 0) return [...agents];
  const byId = new Map(agents.map((a) => [a.id, a]));
  const ordered: T[] = [];
  const placed = new Set<string>();
  for (const id of savedOrder) {
    const agent = byId.get(id);
    if (agent && !placed.has(id)) {
      ordered.push(agent);
      placed.add(id);
    }
  }
  for (const agent of agents) {
    if (!placed.has(agent.id)) ordered.push(agent);
  }
  return ordered;
}

/**
 * The chip order to save after moving the chip `id` to `toIndex` among the chips of its
 * group (`groupIds`, the chips of one host in the order shown).
 *
 * The result names every configured agent once, so ids of removed agents are dropped and
 * new agents get a fixed place. Only the places held by the group's chips change: a chip of
 * another host, on screen or hidden by the host selection, keeps exactly the place it had.
 */
export function agentOrderAfterMove(
  agents: readonly Pick<AgentConfig, 'id'>[],
  savedOrder: readonly string[],
  groupIds: readonly string[],
  id: string,
  toIndex: number,
): string[] {
  const current = applyAgentOrder(agents, savedOrder).map((a) => a.id);
  const inGroup = new Set(groupIds);
  // The group as it stands in the full order; `groupIds` only says which chips belong to it.
  const group = current.filter((agentId) => inGroup.has(agentId));
  const from = group.indexOf(id);
  if (from < 0) return current;
  const moved = moveItem(group, from, toIndex);
  let next = 0;
  return current.map((agentId) => (inGroup.has(agentId) ? moved[next++] : agentId));
}

/**
 * The agent chips in display order. With one host selected, or only one host configured,
 * that is the agents in chip order, with no host shown. In the All hosts view of several
 * hosts the chips are ordered by host, in the order the hosts are configured (the order of
 * the header's host pills), and each host's chips are introduced by its name.
 *
 * Chip order is the configured order with the saved `agentOrder` applied
 * (`applyAgentOrder`). It decides the order inside a host and never moves a chip to
 * another host's group, so a host shows its chips in the same order in every view.
 */
export function layoutAgentChips(
  configuredAgents: readonly AgentConfig[],
  hosts: readonly Pick<HostConfig, 'id' | 'name'>[],
  hostFilter: string | null,
  agentOrder: readonly string[] = [],
): AgentChipLayout {
  const agents = applyAgentOrder(configuredAgents, agentOrder);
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
      groups: [{ key: hosts[0]?.id ?? '', hostName: hosts[0]?.name ?? null, agents }],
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

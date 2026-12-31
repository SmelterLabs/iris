/**
 * Single shared resolver for "New session" entry points.
 *
 * Sidebar `+ New`, `Ctrl+N`, `Ctrl+K` ("Start a new session"), and the phone header `+`
 * all flow through `resolveNewSessionTarget` so identical context always targets the exact
 * same host, agent, and project. Plain TypeScript with no Svelte or DOM dependency.
 */
import { planNewSession, type NewSessionPlan, type NewSessionPlanInput, type NewSessionTrigger } from './quickSession';
import type { AgentConfig, HostConfig } from './types';
import { formatHostAgent } from './waitingList';

export interface NewSessionTargetContext {
  /** Currently selected sidebar agent filter chip, if any (`null` = All agents). */
  sidebarAgentFilter?: string | null;
}

/**
 * Normalize a new-session trigger with shared UI context so every entry point (`+ New`,
 * `Ctrl+N`, `Ctrl+K`, phone `+`) resolves identically while preserving explicit overrides
 * such as `/new` in an open chat or an agent chip's context menu.
 */
export function buildNewSessionTrigger(
  trigger: NewSessionTrigger | null | undefined,
  context: NewSessionTargetContext = {},
): NewSessionTrigger | null {
  const sidebarAgent = context.sidebarAgentFilter?.trim() || null;
  if (!trigger) {
    return sidebarAgent ? { preferredAgentId: sidebarAgent } : null;
  }
  if (trigger.agentId || trigger.preferredAgentId || !sidebarAgent) {
    return trigger;
  }
  return { ...trigger, preferredAgentId: sidebarAgent };
}

export interface ResolvedNewSessionTarget {
  plan: NewSessionPlan;
  trigger: NewSessionTrigger | null;
  agent: AgentConfig | null;
  host: HostConfig | null;
  /** `host › agent` when multiple hosts are configured, else `agent`. */
  label: string | null;
}

export interface ResolveNewSessionTargetInput extends Omit<NewSessionPlanInput, 'trigger'> {
  trigger?: NewSessionTrigger | null;
  sidebarAgentFilter?: string | null;
}

/** Format the target label shown near the composer Send area on a new chat. */
export function formatNewChatTarget(
  agentName: string | null | undefined,
  hostName: string | null | undefined,
  hostCount: number,
): string {
  const agent = agentName?.trim() ?? '';
  if (hostCount > 1) return formatHostAgent(hostName, agent);
  return agent || (hostName?.trim() ?? '');
}

/** Resolve the full new-session plan and target host/agent under shared context. */
export function resolveNewSessionTarget(
  input: ResolveNewSessionTargetInput,
): ResolvedNewSessionTarget {
  const trigger = buildNewSessionTrigger(input.trigger, {
    sidebarAgentFilter: input.sidebarAgentFilter,
  });
  const plan = planNewSession({
    trigger,
    inView: input.inView,
    defaults: input.defaults,
    roster: input.roster,
    sessions: input.sessions,
  });
  const targetAgentId =
    plan.kind === 'create' ? plan.prefill.agentId : (input.inView?.agentId ?? null);
  const agent = targetAgentId
    ? (input.roster.agents.find((a) => a.id === targetAgentId) ?? null)
    : null;
  const host = agent
    ? (input.roster.hosts.find((h) => h.id === agent.hostId) ?? null)
    : null;
  const label = agent
    ? formatNewChatTarget(agent.name, host?.name ?? null, input.roster.hosts.length)
    : null;
  return { plan, trigger, agent, host, label };
}

/**
 * One-shot navigation request to a Settings section from outside Settings:
 * - opening one project's editor in Projects (a project's "Change folder" in the sidebar)
 * - opening one agent's page in Agents (an agent chip's "Set default model…" or "Agent settings…")
 *
 * The Settings view is mounted only while it is open, so the caller leaves the request here
 * and opens Settings on the section; the section takes the request once it has mounted.
 * Taking it clears it. Nothing here is saved.
 */
export type AgentPageTab = 'models' | 'voice' | 'details';

const pending = $state<{
  projectId: string | null;
  agentId: string | null;
  agentTab: AgentPageTab;
  addAgentHostId: string | null;
  providersTarget: { hostId: string; agentId: string | null } | null;
}>({
  projectId: null,
  agentId: null,
  agentTab: 'models',
  addAgentHostId: null,
  providersTarget: null,
});

export const settingsFocus = {
  /** The project whose editor is asked for, if any. Reading it does not take it. */
  get projectId(): string | null {
    return pending.projectId;
  },

  editProject(projectId: string): void {
    pending.projectId = projectId || null;
  },

  takeProject(): string | null {
    const id = pending.projectId;
    pending.projectId = null;
    return id;
  },

  /** The agent whose page is asked for, if any. Reading it does not take it. */
  get agentId(): string | null {
    return pending.agentId;
  },

  openAgent(agentId: string, tab: AgentPageTab = 'models'): void {
    pending.agentId = agentId || null;
    pending.agentTab = tab;
    pending.addAgentHostId = null;
  },

  takeAgent(): { agentId: string; tab: AgentPageTab } | null {
    if (!pending.agentId) return null;
    const result = { agentId: pending.agentId, tab: pending.agentTab };
    pending.agentId = null;
    return result;
  },

  /** Host id to preselect when opening the Add Agent form under Settings → Agents. */
  get addAgentHostId(): string | null {
    return pending.addAgentHostId;
  },

  openAddAgent(hostId: string): void {
    pending.addAgentHostId = hostId || null;
    pending.agentId = null;
  },

  takeAddAgentHostId(): string | null {
    const id = pending.addAgentHostId;
    pending.addAgentHostId = null;
    return id;
  },

  /** Gateway/agent to preselect when opening Settings → Providers & accounts. */
  get providersTarget(): { hostId: string; agentId: string | null } | null {
    return pending.providersTarget;
  },

  openProviders(hostId: string, agentId?: string | null): void {
    pending.providersTarget = hostId ? { hostId, agentId: agentId || null } : null;
  },

  takeProviders(): { hostId: string; agentId: string | null } | null {
    const target = pending.providersTarget;
    pending.providersTarget = null;
    return target;
  },
};

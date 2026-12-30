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
}>({
  projectId: null,
  agentId: null,
  agentTab: 'models',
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
  },

  takeAgent(): { agentId: string; tab: AgentPageTab } | null {
    if (!pending.agentId) return null;
    const result = { agentId: pending.agentId, tab: pending.agentTab };
    pending.agentId = null;
    return result;
  },
};

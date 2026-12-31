import { describe, expect, it } from 'vitest';
import {
  buildNewSessionTrigger,
  formatNewChatTarget,
  resolveNewSessionTarget,
} from './newSessionTarget';
import { EMPTY_NEW_SESSION_DEFAULTS } from './sessionDefaults';
import type { AgentConfig, HostConfig, NewSessionDefaults, ProjectConfig } from './types';

const hosts: HostConfig[] = [
  { id: 'host-local', name: 'Workstation', baseUrl: 'http://127.0.0.1:8642', secretRef: 'iris:host:local' },
  { id: 'host-lab', name: 'Lab Server', baseUrl: 'http://10.0.0.5:8642', secretRef: 'iris:host:lab' },
];
const agents: AgentConfig[] = [
  { id: 'agent-local', hostId: 'host-local', profile: null, name: 'Primary', color: '#6366f1', defaultProject: null },
  { id: 'agent-lab', hostId: 'host-lab', profile: null, name: 'Primary', color: '#10b981', defaultProject: null },
  { id: 'agent-docs', hostId: 'host-local', profile: 'docs', name: 'Docs', color: '#f59e0b', defaultProject: null },
];
const projects: ProjectConfig[] = [
  { id: 'p-demo', name: 'Demo', path: '/workspace/demo' },
  { id: 'p-docs', name: 'Docs', path: '/workspace/docs', defaultAgentId: 'agent-docs' },
];

function defaults(patch: Partial<NewSessionDefaults> = {}): NewSessionDefaults {
  return { ...EMPTY_NEW_SESSION_DEFAULTS, ...patch };
}

describe('newSessionTarget', () => {
  it('resolves the exact same target for Sidebar + New, Ctrl+N, Ctrl+K, and phone + under identical context', () => {
    const shared = {
      inView: null,
      defaults: defaults({ agentId: 'agent-local' }),
      roster: { hosts, agents, projects },
      sessions: [],
      sidebarAgentFilter: 'agent-lab',
    };

    const sidebarPlusNew = resolveNewSessionTarget({
      ...shared,
      trigger: { preferredAgentId: 'agent-lab' },
    });
    const ctrlN = resolveNewSessionTarget({ ...shared, trigger: null });
    const ctrlK = resolveNewSessionTarget({ ...shared, trigger: null });
    const phoneHeaderPlus = resolveNewSessionTarget({ ...shared, trigger: null });

    expect(ctrlN.plan).toEqual(sidebarPlusNew.plan);
    expect(ctrlK.plan).toEqual(sidebarPlusNew.plan);
    expect(phoneHeaderPlus.plan).toEqual(sidebarPlusNew.plan);
    expect(sidebarPlusNew.agent?.id).toBe('agent-lab');
    expect(sidebarPlusNew.label).toBe('Lab Server › Primary');
  });

  it('respects explicit project defaults and /new overrides over the selected sidebar agent chip', () => {
    // Project default wins over sidebar agent filter.
    const projectAction = resolveNewSessionTarget({
      trigger: { projectPath: '/workspace/docs' },
      sidebarAgentFilter: 'agent-lab',
      inView: null,
      defaults: defaults(),
      roster: { hosts, agents, projects },
      sessions: [],
    });
    expect(projectAction.plan).toEqual({
      kind: 'create',
      prefill: { agentId: 'agent-docs', projectPath: '/workspace/docs', projectExplicit: true },
      agentSource: 'project-default',
    });

    // Explicit /new override on an open chat wins over sidebar agent filter.
    const slashNew = resolveNewSessionTarget({
      trigger: { agentId: 'agent-local', projectPath: '/workspace/demo' },
      sidebarAgentFilter: 'agent-lab',
      inView: { agentId: 'agent-local', projectPath: '/workspace/demo' },
      defaults: defaults(),
      roster: { hosts, agents, projects },
      sessions: [],
    });
    expect(slashNew.plan).toEqual({
      kind: 'create',
      prefill: { agentId: 'agent-local', projectPath: '/workspace/demo', projectExplicit: true },
      agentSource: 'explicit',
    });
    expect(buildNewSessionTrigger({ agentId: 'agent-local' }, { sidebarAgentFilter: 'agent-lab' })).toEqual({
      agentId: 'agent-local',
    });
  });

  it('never reuses a mismatched untouched draft when the selected sidebar agent chip points elsewhere', () => {
    const untouchedOnLocal = {
      agentId: 'agent-local',
      projectPath: '/workspace/demo',
      emptyNew: true,
    };

    const result = resolveNewSessionTarget({
      trigger: null,
      sidebarAgentFilter: 'agent-lab',
      inView: untouchedOnLocal,
      defaults: defaults({ projectId: 'p-demo' }),
      roster: { hosts, agents, projects },
      sessions: [],
    });
    expect(result.plan).toEqual({
      kind: 'create',
      prefill: { agentId: 'agent-lab', projectPath: '/workspace/demo', projectExplicit: true },
      agentSource: 'explicit',
    });
    expect(result.label).toBe('Lab Server › Primary');
  });

  it('formats host › agent when multiple hosts exist and plain agent name for a single host', () => {
    expect(formatNewChatTarget('Primary', 'Lab Server', 2)).toBe('Lab Server › Primary');
    expect(formatNewChatTarget('Primary', 'Workstation', 1)).toBe('Primary');
  });
});

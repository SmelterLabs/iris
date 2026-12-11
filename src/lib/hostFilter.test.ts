import { describe, expect, it } from 'vitest';
import {
  agentFilterForHost,
  layoutAgentChips,
  parseHostFilter,
  parseStartupAgentId,
  resolveStartupView,
  toggleHostFilter,
  validAgentFilter,
} from './hostFilter';
import type { AgentConfig } from './types';

const HOSTS = [
  { id: 'host-local', name: 'Local Host' },
  { id: 'host-remote', name: 'Remote Host' },
];

function agent(id: string, hostId: string): AgentConfig {
  return { id, hostId, profile: null, name: id, color: '#6366f1', defaultProject: null };
}

// Configured in an order that mixes the two hosts.
const AGENTS = [
  agent('agent-alpha', 'host-local'),
  agent('agent-gamma', 'host-remote'),
  agent('agent-beta', 'host-local'),
  agent('agent-delta', 'host-remote'),
];

describe('parseHostFilter', () => {
  it('keeps a saved host that is still configured', () => {
    expect(parseHostFilter('host-remote', HOSTS)).toBe('host-remote');
  });

  it('falls back to All hosts for a missing, removed or malformed value', () => {
    expect(parseHostFilter(undefined, HOSTS)).toBeNull();
    expect(parseHostFilter(null, HOSTS)).toBeNull();
    expect(parseHostFilter('host-removed', HOSTS)).toBeNull();
    expect(parseHostFilter(7, HOSTS)).toBeNull();
    expect(parseHostFilter('host-local', [])).toBeNull();
  });
});

describe('parseStartupAgentId', () => {
  it('keeps an id and treats anything else as not set', () => {
    expect(parseStartupAgentId('agent-alpha')).toBe('agent-alpha');
    expect(parseStartupAgentId(' agent-alpha ')).toBe('agent-alpha');
    expect(parseStartupAgentId(undefined)).toBeNull();
    expect(parseStartupAgentId(null)).toBeNull();
    expect(parseStartupAgentId('  ')).toBeNull();
    expect(parseStartupAgentId(7)).toBeNull();
  });
});

describe('resolveStartupView', () => {
  it('opens on All agents and the saved host when no startup agent is set', () => {
    expect(resolveStartupView(null, null, AGENTS)).toEqual({ hostFilter: null, agentFilter: null });
    expect(resolveStartupView(null, 'host-remote', AGENTS)).toEqual({
      hostFilter: 'host-remote',
      agentFilter: null,
    });
  });

  it('selects the startup agent, keeping a saved host that shows it', () => {
    expect(resolveStartupView('agent-beta', null, AGENTS)).toEqual({
      hostFilter: null,
      agentFilter: 'agent-beta',
    });
    expect(resolveStartupView('agent-beta', 'host-local', AGENTS)).toEqual({
      hostFilter: 'host-local',
      agentFilter: 'agent-beta',
    });
  });

  it('opens on All hosts when the saved host would hide the startup agent', () => {
    expect(resolveStartupView('agent-beta', 'host-remote', AGENTS)).toEqual({
      hostFilter: null,
      agentFilter: 'agent-beta',
    });
  });

  it('falls back to All agents, and leaves the saved host alone, for a removed agent', () => {
    expect(resolveStartupView('agent-removed', 'host-remote', AGENTS)).toEqual({
      hostFilter: 'host-remote',
      agentFilter: null,
    });
  });
});

describe('toggleHostFilter', () => {
  it('selects a host, and returns to All hosts from the selected one', () => {
    expect(toggleHostFilter(null, 'host-local')).toBe('host-local');
    expect(toggleHostFilter('host-local', 'host-remote')).toBe('host-remote');
    expect(toggleHostFilter('host-remote', 'host-remote')).toBeNull();
  });
});

describe('layoutAgentChips', () => {
  const ids = (layout: ReturnType<typeof layoutAgentChips>) =>
    layout.groups.map((g) => [g.hostName, g.agents.map((a) => a.id)]);

  it('orders the chips by host, in host order, in the All hosts view', () => {
    const layout = layoutAgentChips(AGENTS, HOSTS, null);
    expect(layout.showHosts).toBe(true);
    expect(ids(layout)).toEqual([
      ['Local Host', ['agent-alpha', 'agent-beta']],
      ['Remote Host', ['agent-gamma', 'agent-delta']],
    ]);
  });

  it('follows the order of the hosts, not of the agents', () => {
    const layout = layoutAgentChips(AGENTS, [...HOSTS].reverse(), null);
    expect(layout.groups.map((g) => g.hostName)).toEqual(['Remote Host', 'Local Host']);
  });

  it('skips a host without agents and keeps agents of an unknown host last', () => {
    const layout = layoutAgentChips(
      [agent('agent-stray', 'host-gone'), agent('agent-alpha', 'host-local')],
      HOSTS,
      null,
    );
    expect(ids(layout)).toEqual([
      ['Local Host', ['agent-alpha']],
      [null, ['agent-stray']],
    ]);
  });

  it('shows no hosts when only one is configured', () => {
    const layout = layoutAgentChips(AGENTS.slice(0, 1), HOSTS.slice(0, 1), null);
    expect(layout.showHosts).toBe(false);
    expect(layout.groups).toHaveLength(1);
  });

  it('shows only the selected host, without a host label', () => {
    const layout = layoutAgentChips(AGENTS, HOSTS, 'host-remote');
    expect(layout.showHosts).toBe(false);
    expect(ids(layout)).toEqual([['Remote Host', ['agent-gamma', 'agent-delta']]]);
  });
});

describe('agentFilterForHost', () => {
  it('shows every agent in the All hosts view', () => {
    expect(agentFilterForHost('agent-alpha', null, AGENTS)).toBeNull();
  });

  it('keeps the selected agent when it is on the host', () => {
    expect(agentFilterForHost('agent-beta', 'host-local', AGENTS)).toBe('agent-beta');
  });

  it('never keeps an agent the host does not have', () => {
    expect(agentFilterForHost('agent-alpha', 'host-remote', AGENTS)).toBe('agent-gamma');
    expect(agentFilterForHost(null, 'host-remote', AGENTS)).toBe('agent-gamma');
    expect(agentFilterForHost('agent-alpha', 'host-empty', AGENTS)).toBeNull();
  });
});

describe('validAgentFilter', () => {
  it('clears a filter whose agent has no chip', () => {
    expect(validAgentFilter('agent-alpha', AGENTS)).toBe('agent-alpha');
    expect(validAgentFilter('agent-removed', AGENTS)).toBeNull();
    expect(validAgentFilter(null, AGENTS)).toBeNull();
  });
});

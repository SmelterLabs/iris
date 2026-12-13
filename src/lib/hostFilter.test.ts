import { describe, expect, it } from 'vitest';
import {
  agentFilterForHost,
  agentOrderAfterMove,
  applyAgentOrder,
  layoutAgentChips,
  parseAgentOrder,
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

describe('parseAgentOrder', () => {
  it('keeps agent ids and drops anything else', () => {
    expect(parseAgentOrder(['agent-beta', ' agent-alpha ', 'agent-beta', '', 7, null])).toEqual([
      'agent-beta',
      'agent-alpha',
    ]);
    expect(parseAgentOrder(undefined)).toEqual([]);
    expect(parseAgentOrder('agent-alpha')).toEqual([]);
  });
});

describe('applyAgentOrder', () => {
  const ids = (list: readonly { id: string }[]) => list.map((a) => a.id);

  it('leaves the configured order alone when nothing is saved', () => {
    expect(ids(applyAgentOrder(AGENTS, []))).toEqual(['agent-alpha', 'agent-gamma', 'agent-beta', 'agent-delta']);
  });

  it('puts the saved agents first, in the saved order', () => {
    expect(ids(applyAgentOrder(AGENTS, ['agent-delta', 'agent-beta', 'agent-gamma', 'agent-alpha']))).toEqual([
      'agent-delta',
      'agent-beta',
      'agent-gamma',
      'agent-alpha',
    ]);
  });

  it('lists agents added since the order was saved after it, in configured order', () => {
    expect(ids(applyAgentOrder(AGENTS, ['agent-beta', 'agent-alpha']))).toEqual([
      'agent-beta',
      'agent-alpha',
      'agent-gamma',
      'agent-delta',
    ]);
  });

  it('ignores ids of removed agents and repeated ids', () => {
    expect(ids(applyAgentOrder(AGENTS.slice(0, 2), ['agent-removed', 'agent-gamma', 'agent-gamma']))).toEqual([
      'agent-gamma',
      'agent-alpha',
    ]);
  });
});

describe('agentOrderAfterMove', () => {
  const ALL = ['agent-alpha', 'agent-gamma', 'agent-beta', 'agent-delta'];

  it('moves a chip among all chips when one host holds them', () => {
    expect(agentOrderAfterMove(AGENTS, [], ALL, 'agent-delta', 0)).toEqual([
      'agent-delta',
      'agent-alpha',
      'agent-gamma',
      'agent-beta',
    ]);
    expect(agentOrderAfterMove(AGENTS, [], ALL, 'agent-alpha', 2)).toEqual([
      'agent-gamma',
      'agent-beta',
      'agent-alpha',
      'agent-delta',
    ]);
  });

  it('edits the saved order, not the configured one', () => {
    const saved = ['agent-delta', 'agent-gamma', 'agent-beta', 'agent-alpha'];
    expect(agentOrderAfterMove(AGENTS, saved, saved, 'agent-alpha', 1)).toEqual([
      'agent-delta',
      'agent-alpha',
      'agent-gamma',
      'agent-beta',
    ]);
  });

  it('changes only the places of the moved chip\'s host', () => {
    // Local Host shows alpha, beta. Gamma and delta (Remote Host) keep their places,
    // whether they are on screen in another group or hidden by the host selection.
    const next = agentOrderAfterMove(AGENTS, [], ['agent-alpha', 'agent-beta'], 'agent-beta', 0);
    expect(next).toEqual(['agent-beta', 'agent-gamma', 'agent-alpha', 'agent-delta']);
    expect(layoutAgentChips(AGENTS, HOSTS, 'host-remote', next).groups[0].agents.map((a) => a.id)).toEqual([
      'agent-gamma',
      'agent-delta',
    ]);
  });

  it('gives new agents a place and prunes removed ones', () => {
    const saved = ['agent-removed', 'agent-beta', 'agent-alpha'];
    expect(agentOrderAfterMove(AGENTS, saved, ['agent-beta', 'agent-alpha'], 'agent-alpha', 0)).toEqual([
      'agent-alpha',
      'agent-beta',
      'agent-gamma',
      'agent-delta',
    ]);
  });

  it('clamps the target and ignores a chip that is not in the group', () => {
    expect(agentOrderAfterMove(AGENTS, [], ['agent-alpha', 'agent-beta'], 'agent-alpha', 9)).toEqual([
      'agent-beta',
      'agent-gamma',
      'agent-alpha',
      'agent-delta',
    ]);
    expect(agentOrderAfterMove(AGENTS, [], ['agent-alpha', 'agent-beta'], 'agent-gamma', 0)).toEqual(ALL);
  });
});

describe('layoutAgentChips with a saved chip order', () => {
  const ids = (layout: ReturnType<typeof layoutAgentChips>) =>
    layout.groups.map((g) => [g.hostName, g.agents.map((a) => a.id)]);
  const SAVED = ['agent-delta', 'agent-beta', 'agent-gamma', 'agent-alpha'];

  it('orders the chips inside each host and keeps the hosts in host order', () => {
    expect(ids(layoutAgentChips(AGENTS, HOSTS, null, SAVED))).toEqual([
      ['Local Host', ['agent-beta', 'agent-alpha']],
      ['Remote Host', ['agent-delta', 'agent-gamma']],
    ]);
  });

  it('shows a host in the same order whether or not it is the selected one', () => {
    expect(ids(layoutAgentChips(AGENTS, HOSTS, 'host-local', SAVED))).toEqual([
      ['Local Host', ['agent-beta', 'agent-alpha']],
    ]);
    expect(ids(layoutAgentChips(AGENTS, HOSTS, 'host-remote', SAVED))).toEqual([
      ['Remote Host', ['agent-delta', 'agent-gamma']],
    ]);
  });

  it('orders the whole row when one host is configured', () => {
    const oneHost = AGENTS.map((a) => ({ ...a, hostId: 'host-local' }));
    expect(ids(layoutAgentChips(oneHost, HOSTS.slice(0, 1), null, SAVED))).toEqual([['Local Host', SAVED]]);
  });

  it('keeps a move made under one host selection when the selection changes', () => {
    // Remote Host selected: gamma, delta. Delta is moved first.
    const next = agentOrderAfterMove(AGENTS, [], ['agent-gamma', 'agent-delta'], 'agent-delta', 0);
    expect(ids(layoutAgentChips(AGENTS, HOSTS, null, next))).toEqual([
      ['Local Host', ['agent-alpha', 'agent-beta']],
      ['Remote Host', ['agent-delta', 'agent-gamma']],
    ]);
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

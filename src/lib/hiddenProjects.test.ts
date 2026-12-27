import { describe, expect, it, vi } from 'vitest';
import { hiddenProjectKey, hiddenSessionTest, unconfiguredFolders } from './hiddenProjects';
import * as sessionsMod from './sessions';
import type { AgentConfig, HiddenProject, ProjectConfig, SessionSummary } from './types';

const AGENTS: AgentConfig[] = [
  { id: 'agent-alpha', hostId: 'host-local', profile: null, name: 'Alpha', color: '#6366f1', defaultProject: '/work/notes' },
];
const at = (cwd: string | null, more: Record<string, unknown> = {}) => ({
  cwd,
  gitRepoRoot: null,
  agentId: 'agent-beta',
  hostId: 'host-local',
  createdAt: 1,
  ...more,
});
const project = (path: string): ProjectConfig => ({ id: path, name: path, path });
const test = (entries: HiddenProject[], projects: ProjectConfig[] = []) => hiddenSessionTest(entries, projects, AGENTS);

describe('hidden folders of an inferred group', () => {
  const isHidden = test([{ name: 'notes', path: '/work/notes', hostId: 'host-local', hiddenAt: 10 }]);

  it('hides that folder on that host and nothing of the same name elsewhere', () => {
    expect(isHidden(at('/work/Notes/'))).toBe(true);
    expect(isHidden(at('/other/notes'))).toBe(false);
    expect(isHidden(at('/work/notes', { hostId: 'host-remote' }))).toBe(false);
    expect(isHidden(at('/work/notes/deeper'))).toBe(false);
    expect(isHidden(at(null))).toBe(false);
  });

  it('follows the folder a session is grouped by', () => {
    expect(isHidden(at('/work/notes/deeper', { gitRepoRoot: '/work/notes' }))).toBe(true);
    expect(isHidden(at(null, { agentId: 'agent-alpha' }))).toBe(true);
  });

  it('stays hidden when there is new activity, but shows a session being started there', () => {
    expect(isHidden(at('/work/notes', { updatedAt: 99, createdAt: 99 }))).toBe(true);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 11 }))).toBe(false);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 9 }))).toBe(true);
  });
});

describe('a removed project', () => {
  const entry = { name: 'Outer', path: '/work/outer', hiddenAt: 10 };

  it('hides what it held on every host, subfolders included', () => {
    const isHidden = test([entry]);
    expect(isHidden(at('/work/outer'))).toBe(true);
    expect(isHidden(at('/work/outer/web', { hostId: 'host-remote' }))).toBe(true);
    expect(isHidden(at('/work/outer-two'))).toBe(false);
  });

  it('leaves a project configured inside it, and is not shown by one around it', () => {
    expect(test([entry], [project('/work/outer/inner')])(at('/work/outer/inner/src'))).toBe(false);
    expect(test([entry], [project('/work')])(at('/work/outer/src'))).toBe(true);
  });
});

it('lists the folders under a heading once per host, without the configured ones', () => {
  const sessions = [at('/work/notes'), at('/work/notes/'), at('/work/notes', { hostId: 'host-remote' }), at('/demo/notes')];
  expect(unconfiguredFolders(sessions, [project('/demo/notes')], AGENTS, 'notes')).toEqual([
    { name: 'notes', path: '/work/notes', hostId: 'host-local' },
    { name: 'notes', path: '/work/notes', hostId: 'host-remote' },
  ]);
});

describe('edge cases and parity', () => {
  it('preserves Windows drive letters, backslashes, trailing slashes, and sibling prefix boundaries', () => {
    const entries: HiddenProject[] = [
      { name: 'App', path: 'C:\\Work\\App\\', hiddenAt: 20 },
      { name: 'Scratch', path: 'D:\\Scratch\\Dir/', hostId: 'host-a', hiddenAt: 20 },
      { name: 'Drive', path: 'E:\\', hiddenAt: 20 },
    ];
    const isHidden = hiddenSessionTest(entries, [project('C:\\Work\\App\\Nested')], AGENTS);

    expect(isHidden(at('c:/work/app'))).toBe(true);
    expect(isHidden(at('C:\\work\\APP\\sub\\file'))).toBe(true);
    expect(isHidden(at('C:\\Work\\App2'))).toBe(false);
    expect(isHidden(at('C:\\Work\\App-extra\\src'))).toBe(false);
    expect(isHidden(at('C:\\Work\\App\\Nested\\src'))).toBe(false);
    expect(isHidden(at('d:/scratch/dir', { hostId: 'host-a' }))).toBe(true);
    expect(isHidden(at('d:/scratch/dir/', { hostId: 'host-b' }))).toBe(false);
    expect(isHidden(at('d:/scratch/dir/sub', { hostId: 'host-a' }))).toBe(false);
    expect(isHidden(at('e:/anything/here'))).toBe(true);
    expect(isHidden(at('e:'))).toBe(true);
  });

  it('never caches localOnly verdicts across sessions with different createdAt values', () => {
    const entries: HiddenProject[] = [
      { name: 'Notes', path: '/work/notes', hostId: 'host-local', hiddenAt: 100 },
      { name: 'Removed', path: '/work/removed', hiddenAt: 100 },
    ];
    const isHidden = hiddenSessionTest(entries, [], AGENTS);

    // Warm non-localOnly cache first, then test localOnly before, equal, and after hiddenAt.
    expect(isHidden(at('/work/notes', { createdAt: 200 }))).toBe(true);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 101 }))).toBe(false);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 100 }))).toBe(true);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 99 }))).toBe(true);
    expect(isHidden(at('/work/notes', { localOnly: true, createdAt: 500 }))).toBe(false);
    expect(isHidden(at('/work/notes', { createdAt: 500 }))).toBe(true);

    // Same check for global (removed project) entries.
    expect(isHidden(at('/work/removed/sub', { createdAt: 200 }))).toBe(true);
    expect(isHidden(at('/work/removed/sub', { localOnly: true, createdAt: 101 }))).toBe(false);
    expect(isHidden(at('/work/removed/sub', { localOnly: true, createdAt: 100 }))).toBe(true);
    expect(isHidden(at('/work/removed/sub', { localOnly: true, createdAt: 50 }))).toBe(true);
  });

  it('respects nested global hidden roots with different hiddenAt timestamps', () => {
    const entries: HiddenProject[] = [
      { name: 'Inner', path: '/work/outer/inner', hiddenAt: 10 },
      { name: 'Outer', path: '/work/outer', hiddenAt: 50 },
    ];
    const isHidden = hiddenSessionTest(entries, [], AGENTS);
    // Created after inner was hidden, but before outer was hidden -> still hidden by outer.
    expect(isHidden(at('/work/outer/inner/src', { localOnly: true, createdAt: 25 }))).toBe(true);
    // Created after both -> shown.
    expect(isHidden(at('/work/outer/inner/src', { localOnly: true, createdAt: 51 }))).toBe(false);
  });

  it('uses the first matching agent entry when agent IDs collide', () => {
    const dupAgents: AgentConfig[] = [
      { id: 'dup', hostId: 'host-local', profile: null, name: 'First', color: '#111', defaultProject: null },
      { id: 'dup', hostId: 'host-local', profile: null, name: 'Second', color: '#222', defaultProject: '/work/notes' },
    ];
    const isHidden = hiddenSessionTest(
      [{ name: 'notes', path: '/work/notes', hostId: 'host-local', hiddenAt: 10 }],
      [],
      dupAgents,
    );
    expect(isHidden(at(null, { agentId: 'dup' }))).toBe(false);
  });

  it('matches the unindexed reference specification across randomized fuzz scenarios', () => {
    type Placed = Pick<SessionSummary, 'cwd' | 'gitRepoRoot' | 'agentId' | 'hostId'> &
      Partial<Pick<SessionSummary, 'localOnly' | 'createdAt'>>;

    const refSessionFolder = (s: Placed, agents: readonly AgentConfig[]): string | null =>
      s.gitRepoRoot?.trim() ||
      s.cwd?.trim() ||
      agents.find((a) => a.id === s.agentId)?.defaultProject?.trim() ||
      null;
    const refConfigured = (s: Placed, folder: string, projects: ProjectConfig[]) =>
      sessionsMod.findMatchingProject(s.cwd, projects) ??
      sessionsMod.findMatchingProject(folder, projects);
    const refIsWithin = (p: string | null | undefined, root: string): boolean => {
      const key = sessionsMod.normalizePathKey(p ?? '');
      return key !== '' && (key === root || key.startsWith(`${root}/`));
    };
    const refHiddenTest = (
      entries: readonly HiddenProject[],
      projects: ProjectConfig[],
      agents: readonly AgentConfig[],
    ) => {
      if (entries.length === 0) return () => false;
      const hidden = entries.map((e) => ({ ...e, root: sessionsMod.normalizePathKey(e.path) }));
      return (s: Placed) => {
        const folder = refSessionFolder(s, agents);
        if (!folder) return false;
        const key = sessionsMod.normalizePathKey(folder);
        const configured = refConfigured(s, folder, projects);
        return hidden.some((entry) => {
          if (s.localOnly && (s.createdAt ?? 0) > (entry.hiddenAt ?? 0)) return false;
          if (entry.hostId) return !configured && entry.hostId === s.hostId && entry.root === key;
          return (
            (refIsWithin(s.cwd, entry.root) || refIsWithin(folder, entry.root)) &&
            (!configured || sessionsMod.normalizePathKey(configured.path).length < entry.root.length)
          );
        });
      };
    };
    const refUnconfigured = (
      sessions: readonly Placed[],
      projects: ProjectConfig[],
      agents: readonly AgentConfig[],
      name: string,
    ): HiddenProject[] => {
      const found = new Map<string, HiddenProject>();
      for (const s of sessions) {
        const path = refSessionFolder(s, agents);
        if (!path || refConfigured(s, path, projects)) continue;
        const entry = { name, path, hostId: s.hostId };
        const key = hiddenProjectKey(entry);
        if (!found.has(key)) found.set(key, entry);
      }
      return [...found.values()];
    };

    // Deterministic Mulberry32 PRNG
    let seed = 0x51d3ba4;
    const next = () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const pick = <T>(arr: readonly T[]): T => arr[Math.floor(next() * arr.length)];

    const pathPool = [
      '/work',
      '/work/app',
      '/work/app/',
      '/work/app///',
      '/work/App/src',
      '/work/app/nested',
      '/work/app/nested/deep',
      '/work/app2',
      '/work/app2/src',
      '/work/other',
      'C:\\Work',
      'C:\\Work\\App',
      'c:/work/app/sub',
      'C:\\Work\\App2',
      'C:\\',
      '/',
      '   ',
      '',
      '\\server\\share\\repo',
      '//server/share/repo/sub',
      '  /work/app/  ',
    ];
    const hosts = ['host-a', 'host-b', 'host-c'];
    const agentIds = ['agent-0', 'agent-1', 'agent-2', 'agent-3', 'agent-missing'];
    const timestamps = [undefined, -10, 0, 10, 20, 30];

    for (let trial = 0; trial < 20; trial += 1) {
      const agents: AgentConfig[] = Array.from({ length: 4 }, (_, i) => ({
        id: `agent-${i}`,
        hostId: pick(hosts),
        profile: null,
        name: `Agent ${i}`,
        color: '#6366f1',
        defaultProject: next() < 0.25 ? null : pick(pathPool),
      }));
      const projects: ProjectConfig[] = Array.from({ length: 6 }, (_, i) => ({
        id: `p-${i}`,
        name: `Project ${i}`,
        path: pick(pathPool),
      }));
      const entries: HiddenProject[] = Array.from({ length: 8 }, (_, i) => ({
        name: `Hidden ${i}`,
        path: pick(pathPool),
        hostId: next() < 0.5 ? pick(hosts) : next() < 0.5 ? null : undefined,
        hiddenAt: pick(timestamps),
      }));
      const sessions: Placed[] = Array.from({ length: 80 }, () => ({
        cwd: next() < 0.2 ? null : pick(pathPool),
        gitRepoRoot: next() < 0.4 ? null : pick(pathPool),
        agentId: pick(agentIds),
        hostId: pick(hosts),
        localOnly: next() < 0.35,
        createdAt: pick(timestamps),
      }));

      const actual = hiddenSessionTest(entries, projects, agents);
      const expected = refHiddenTest(entries, projects, agents);
      for (let i = 0; i < sessions.length; i += 1) {
        expect(actual(sessions[i]), `trial ${trial} session ${i}`).toBe(expected(sessions[i]));
      }
      expect(unconfiguredFolders(sessions, projects, agents, 'group')).toEqual(
        refUnconfigured(sessions, projects, agents, 'group'),
      );
    }
  });

  it('keeps normalizePathKey work O(P + H + unique paths) rather than O(S * (P + H))', () => {
    const projects: ProjectConfig[] = Array.from({ length: 25 }, (_, i) =>
      project(`/workspace/project-${i}`),
    );
    const entries: HiddenProject[] = Array.from({ length: 15 }, (_, i) =>
      i % 2 === 0
        ? { name: `Removed ${i}`, path: `/workspace/removed-${i}`, hiddenAt: 100 }
        : { name: `Scratch ${i}`, path: `/scratch/dir-${i}`, hostId: `host-${i % 4}`, hiddenAt: 100 },
    );
    const agents: AgentConfig[] = Array.from({ length: 10 }, (_, i) => ({
      id: `agent-${i}`,
      hostId: `host-${i % 4}`,
      profile: null,
      name: `Agent ${i}`,
      color: '#6366f1',
      defaultProject: `/workspace/project-${i}`,
    }));
    const sessions = Array.from({ length: 500 }, (_, i) =>
      at(`/workspace/project-${i % 10}/src`, {
        gitRepoRoot: `/workspace/project-${i % 10}`,
        agentId: `agent-${i % 10}`,
        hostId: `host-${i % 4}`,
      }),
    );

    const spy = vi.spyOn(sessionsMod, 'normalizePathKey');
    try {
      const isHidden = hiddenSessionTest(entries, projects, agents);
      for (const s of sessions) isHidden(s);
      // 25 projects + 15 hidden entries + 20 unique session paths = 60 normalizations
      // (unindexed code executed > 20,000 normalizations on this exact input).
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(80);

      spy.mockClear();
      unconfiguredFolders(sessions, projects, agents, 'group');
      // 25 projects + 20 unique session paths = 45 normalizations
      expect(spy.mock.calls.length).toBeGreaterThan(0);
      expect(spy.mock.calls.length).toBeLessThanOrEqual(60);
    } finally {
      spy.mockRestore();
    }
  });
});

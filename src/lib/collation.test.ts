import { describe, expect, it, vi } from 'vitest';
import { compareTextBase } from './collation';
import { sortProviders } from './modelPicker';
import { reconcileSessionChanges, type SessionTouchedFile } from './sessionChanges';
import { collectUniqueProjects, organizeSessions } from './sessions';
import { profileChoices } from './settings/workspace';
import type { AgentConfig, ModelProviderOption, SessionSummary } from './types';

const CORPUS = [
  'a2',
  'a10',
  'a1',
  'A2',
  '0',
  '9',
  '10',
  'Alpha',
  'alpha',
  'ALPHA',
  'beta',
  'Beta',
  'e',
  'é',
  'è',
  'ê',
  'E',
  'É',
  'café',
  'cafe',
  'Cafe',
  'CAFÉ',
  'naïve',
  'naive',
  'résumé',
  'resume',
  '',
  ' ',
  '  ',
  ' a',
  'a ',
  '-',
  '_',
  'a-b',
  'a_b',
  'a b',
  'a/b',
  'a.b',
  'Ω',
  'α',
  'β',
  '日本語',
  '中文',
  '🚀',
  '✨',
  'straße',
  'strasse',
  'Æ',
  'AE',
];

function makeSession(overrides: Partial<SessionSummary>): SessionSummary {
  return {
    id: 'sess-1',
    title: 'Sample session',
    preview: 'Preview text',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Demo App',
    cwd: '/workspace/demo-app',
    gitBranch: 'main',
    model: 'demo-model',
    provider: 'demo-provider',
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1_700_000_000,
    updatedAt: 1_700_000_100,
    messageCount: 4,
    source: 'local',
    ...overrides,
  };
}

function baseLocaleCompare(a: string, b: string): number {
  return a.localeCompare(b, undefined, { sensitivity: 'base' });
}

describe('compareTextBase', () => {
  it('matches localeCompare(undefined, { sensitivity: "base" }) across all pairs', () => {
    for (const a of CORPUS) {
      for (const b of CORPUS) {
        expect(Math.sign(compareTextBase(a, b))).toBe(Math.sign(baseLocaleCompare(a, b)));
      }
    }
  });

  it('preserves exact non-numeric base collation order for numbers, case, accents, punctuation, and Unicode', () => {
    const expected = [...CORPUS].sort(baseLocaleCompare);
    const actual = [...CORPUS].sort(compareTextBase);
    expect(actual).toEqual(expected);

    // Explicitly locks down non-numeric ordering (sensitivity: 'base' without numeric: true).
    expect(['a2', 'a10', 'a1'].sort(compareTextBase)).toEqual(
      ['a2', 'a10', 'a1'].sort(baseLocaleCompare),
    );
    expect(compareTextBase('café', 'CAFE')).toBe(0);
    expect(compareTextBase('naïve', 'NAIVE')).toBe(0);
  });
});

describe('cached collator sort paths', () => {
  const now = 1_700_500_000;

  it('preserves exact organizeSessions and collectUniqueProjects order with zero localeCompare or Collator calls', () => {
    const sessions: SessionSummary[] = CORPUS.map((text, idx) =>
      makeSession({
        id: `s-${idx}`,
        title: text,
        agentId: `agent-${idx % 10}`,
        agentName: CORPUS[(idx * 7) % CORPUS.length] || `Agent-${idx}`,
        projectName: CORPUS[(idx * 11) % CORPUS.length] || 'Unassigned',
        pinned: idx === 5,
        updatedAt: now - idx * 10,
      }),
    );

    // Reference expected order using original localeCompare semantics.
    const expectedTitlesAsc = [...sessions]
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return baseLocaleCompare(a.title, b.title) || a.updatedAt - b.updatedAt;
      })
      .map((s) => s.id);
    const expectedTitlesDesc = [...sessions]
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return -(baseLocaleCompare(a.title, b.title) || a.updatedAt - b.updatedAt);
      })
      .map((s) => s.id);
    const expectedProjects = [
      ...new Set(sessions.map((s) => s.projectName.trim()).filter(Boolean)),
    ].sort(baseLocaleCompare);

    let byTitleAsc: ReturnType<typeof organizeSessions>;
    let byTitleDesc: ReturnType<typeof organizeSessions>;
    let byProject: ReturnType<typeof organizeSessions>;
    let byAgent: ReturnType<typeof organizeSessions>;
    let uniqueProjects: string[];

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare');
    const collatorSpy = vi.spyOn(Intl, 'Collator');
    try {
      byTitleAsc = organizeSessions(sessions, {
        groupBy: 'none',
        orderBy: 'title',
        direction: 'asc',
        nowSec: now,
      });
      byTitleDesc = organizeSessions(sessions, {
        groupBy: 'none',
        orderBy: 'title',
        direction: 'desc',
        nowSec: now,
      });
      byProject = organizeSessions(sessions, {
        groupBy: 'project',
        orderBy: 'project',
        direction: 'asc',
        nowSec: now,
      });
      byAgent = organizeSessions(sessions, {
        groupBy: 'agent',
        orderBy: 'agent',
        direction: 'desc',
        nowSec: now,
      });
      uniqueProjects = collectUniqueProjects(sessions);

      expect(localeSpy).toHaveBeenCalledTimes(0);
      expect(collatorSpy).toHaveBeenCalledTimes(0);
    } finally {
      localeSpy.mockRestore();
      collatorSpy.mockRestore();
    }

    const expectedProjectLabels = [...byProject.map((g) => g.label)].sort((a, b) => {
      const aUn = a === 'Unassigned' ? 900 : 100;
      const bUn = b === 'Unassigned' ? 900 : 100;
      if (aUn !== bUn) return aUn - bUn;
      return baseLocaleCompare(a, b);
    });
    const expectedAgentLabels = [...byAgent.map((g) => g.label)].sort(
      (a, b) => -baseLocaleCompare(a, b),
    );

    expect(byTitleAsc[0].sessions.map((s) => s.id)).toEqual(expectedTitlesAsc);
    expect(byTitleDesc[0].sessions.map((s) => s.id)).toEqual(expectedTitlesDesc);
    expect(uniqueProjects).toEqual(expectedProjects);
    expect(byProject.map((g) => g.label)).toEqual(expectedProjectLabels);
    expect(byAgent.map((g) => g.label)).toEqual(expectedAgentLabels);
  });

  it('keeps sibling sort paths (sessionChanges, modelPicker, workspace) free of localeCompare calls', () => {
    const touched: SessionTouchedFile[] = [
      'src/Zeta.ts',
      'src/a10.ts',
      'src/a2.ts',
      'src/a1.ts',
      'src/café.ts',
      'src/Cafe-2.ts',
      'README.md',
    ].map((rel, idx) => ({
      rawPath: `/workspace/demo-app/${rel}`,
      oldRawPath: null,
      action: 'edited',
      editCount: 1,
      inProgress: false,
      committed: false,
      lastOrder: idx,
    }));

    const providers: ModelProviderOption[] = ['Zeta', 'a10', 'a2', 'a1', 'café', 'Alpha'].map(
      (name, idx) => ({
        slug: `p-${idx}`,
        name,
        isCurrent: idx === 5,
        isUserDefined: false,
        authenticated: true,
        models: [],
        featuredModels: [],
      }),
    );

    const agents: AgentConfig[] = [];
    const profiles = ['z-prof', 'a10', 'a2', 'a1', 'Café', 'alpha'];

    const expectedPaths = [
      'README.md',
      'src/a1.ts',
      'src/a10.ts',
      'src/a2.ts',
      'src/café.ts',
      'src/Cafe-2.ts',
      'src/Zeta.ts',
    ].sort(baseLocaleCompare);
    const expectedProviderNames = [
      'Alpha',
      ...['Zeta', 'a10', 'a2', 'a1', 'café'].sort(baseLocaleCompare),
    ];
    const expectedProfiles = [...profiles].sort(baseLocaleCompare);

    const localeSpy = vi.spyOn(String.prototype, 'localeCompare');
    const collatorSpy = vi.spyOn(Intl, 'Collator');
    try {
      const rows = reconcileSessionChanges(touched, null, '/workspace/demo-app');
      const sortedProviders = sortProviders(providers);
      const sortedProfiles = profileChoices(profiles, agents, 'host-local');

      expect(localeSpy).toHaveBeenCalledTimes(0);
      expect(collatorSpy).toHaveBeenCalledTimes(0);

      expect(rows.map((r) => r.path)).toEqual(expectedPaths);
      expect(sortedProviders.map((p) => p.name)).toEqual(expectedProviderNames);
      expect(sortedProfiles).toEqual(expectedProfiles);
    } finally {
      localeSpy.mockRestore();
      collatorSpy.mockRestore();
    }
  });
});

import { describe, expect, it } from 'vitest';
import { filterSessions, GROUP_PREVIEW_COUNT, organizeSessions } from './sessions';
import { deriveSmartFolders, isSeparatedIntoSmartFolder, normalizeSmartFolder } from './smartFolders';
import type { SessionSummary, SmartFolderRule } from './types';

const recent = { orderBy: 'updated', direction: 'desc' } as const;
const checks: SmartFolderRule = {
  id: 'folder-a',
  name: 'Checks',
  titlePrefix: '[Check]',
  alsoShowInRegular: false,
  open: false,
};

function session(id: string, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return Object.freeze({
    id,
    title: '[Check] ' + id,
    preview: '',
    hostId: 'host-local',
    agentId: 'agent-alpha',
    agentName: 'Alpha',
    agentColor: '#6366f1',
    projectName: 'Website',
    cwd: '/workspace/site',
    gitBranch: 'main',
    model: null,
    provider: null,
    status: 'idle',
    pinned: false,
    archived: false,
    createdAt: 1,
    updatedAt: 2,
    messageCount: 2,
    ...overrides,
  });
}

describe('Smart Folder rules', () => {
  it('trims drafts, preserving identity, expansion and additional fields across edits', () => {
    const draft = { ...checks, name: ' Reports ', titlePrefix: ' Q. ', open: true, color: 'blue' };
    expect(normalizeSmartFolder(draft)).toEqual({ ...draft, name: 'Reports', titlePrefix: 'Q.' });
    expect(draft.name).toBe(' Reports ');
  });

  it('ignores blank fields and duplicate identities without hiding unrelated rows', () => {
    const row = session('links');
    const invalid = [
      { ...checks, titlePrefix: ' \t ' },
      { ...checks, name: ' ' },
      { ...checks, id: '' },
    ];
    for (const rule of invalid) expect(normalizeSmartFolder(rule)).toBeNull();
    const view = deriveSmartFolders([row], [
      ...invalid,
      { ...checks, titlePrefix: '[Other]' },
      checks,
    ], recent);
    expect(view.regular).toEqual([row]);
    expect(view.byFolderId).toEqual(new Map([[checks.id, []]]));
  });

  it('matches a literal trimmed prefix, ignoring case and never searching the preview', () => {
    const hit = session('hit', { title: '  [cHeCk] details  ' });
    const exact = session('exact', { title: '[CHECK]' });
    const misses = ['Discuss [Check]', 'Check', '[Checks]', '[Check', 'C', ''].map(
      (title, i) => session(String(i), { title, preview: '[Check] details' }),
    );
    const rule = { ...checks, titlePrefix: '  [Check]  ' };
    const view = deriveSmartFolders([hit, exact, ...misses], [rule], recent);
    expect(view.byFolderId.get(rule.id)).toEqual([hit, exact]);
    expect(view.regular).toEqual(misses);
  });

  it('keeps pins exclusive with and without rules and reclassifies an unpinned or renamed row', () => {
    const match = session('links');
    const pin = session('links', { pinned: true });
    const plain = session('plain', { title: 'Notes' });
    const input = Object.freeze([plain, pin]);
    for (const rules of [[], [checks]]) {
      const view = deriveSmartFolders(input, rules, recent);
      expect(view.pinned).toEqual([pin]);
      expect(view.regular).toEqual([plain]);
      expect(view.search).toEqual([pin, plain]);
      expect(view.byFolderId.size).toBe(rules.length);
      expect(view.byFolderId.get(checks.id) ?? []).toEqual([]);
    }
    const unpinned = deriveSmartFolders([match], [checks], recent);
    expect(unpinned.regular).toEqual([]);
    expect(unpinned.byFolderId.get(checks.id)).toEqual([match]);
    const renamed = { ...match, title: 'Review the results' };
    const after = deriveSmartFolders([renamed], [checks], recent);
    expect(after.regular).toEqual([renamed]);
    expect(after.byFolderId.get(checks.id)).toEqual([]);
    const edited = { ...checks, titlePrefix: 'Review', name: 'Reviews' };
    const revised = deriveSmartFolders([renamed], [edited], recent);
    expect(revised.byFolderId.get(checks.id)).toEqual([renamed]);
  });

  it('lets any separate rule win in either order and keeps one result per agent and id', () => {
    const inclusive = { ...checks, id: 'folder-b', titlePrefix: '[', alsoShowInRegular: true };
    const a = session('shared');
    const b = session('shared', { agentId: 'agent-beta', title: '[Check] archive' });
    const input = [a, b, { ...a }];
    const order = { orderBy: 'title', direction: 'asc' } as const;
    for (const rules of [[checks, inclusive], [inclusive, checks]]) {
      const view = deriveSmartFolders(input, rules, order);
      expect(view.regular).toEqual([]);
      expect(view.search).toEqual([b, a]);
      expect([...view.byFolderId.keys()]).toEqual(rules.map((r) => r.id));
      for (const rule of rules) expect(view.byFolderId.get(rule.id)).toEqual([b, a]);
    }
    const remaining = deriveSmartFolders(input, [inclusive], order);
    expect(remaining.regular).toEqual([b, a]);
    expect(remaining.byFolderId.get(inclusive.id)).toEqual([b, a]);
  });

  it('says which sessions a folder takes out of the regular list, as deriveSmartFolders does', () => {
    const inclusive = { ...checks, id: 'folder-b', titlePrefix: 'Report', alsoShowInRegular: true };
    const rules = [{ ...checks, titlePrefix: ' [check] ' }, inclusive];
    const rows = [
      session('held', { title: '  [CHECK] Links' }),
      session('pinned', { pinned: true }),
      session('shared', { title: 'Report weekly' }),
      session('plain', { title: 'Notes' }),
    ];
    expect(rows.map((s) => isSeparatedIntoSmartFolder(s, rules))).toEqual([true, false, false, false]);
    expect(isSeparatedIntoSmartFolder(rows[0], [inclusive])).toBe(false);
    expect(isSeparatedIntoSmartFolder(rows[0], [{ ...checks, id: ' ' }])).toBe(false);
    const view = deriveSmartFolders(rows, rules, recent);
    expect(rows.filter((s) => isSeparatedIntoSmartFolder(s, rules)))
      .toEqual(view.search.filter((s) => !s.pinned && !view.regular.includes(s)));
  });

  it('uses the same eligible population for folders and search', () => {
    const row = session('visible');
    const eligible = filterSessions([
      row,
      session('internal', { source: 'tool' }),
      session('hidden', { source: 'cron' }),
      session('archived', { archived: true }),
      session('elsewhere', { hostId: 'host-remote' }),
      session('other', { agentId: 'agent-beta' }),
    ], { hostId: row.hostId, agentId: row.agentId, hideAutomated: true });
    const view = deriveSmartFolders(eligible, [checks], recent);
    expect(view.search).toEqual([row]);
    expect(view.byFolderId.get(checks.id)).toEqual([row]);
  });

  it('protects previews, unread state and project recency across six runs, then restores them', () => {
    const docs = { projectName: 'Docs', cwd: '/workspace/docs' };
    const conversations = [3, 2, 1].map((updatedAt) =>
      session('chat-' + updatedAt, { title: 'Draft ' + updatedAt, updatedAt }),
    );
    const baseline = [...conversations, session('guide', { ...docs, title: 'Guide', updatedAt: 4 })];
    // The newest run belongs to the older project, so including it would reverse the order.
    const runs = Array.from({ length: 6 }, (_, i) => session('run-' + i, {
      ...(i === 0 ? docs : {}),
      source: 'cron',
      unread: true,
      updatedAt: 10 + i,
    }));
    const eligible = filterSessions([...baseline, ...runs], { hideAutomated: false });
    const view = deriveSmartFolders(eligible, [checks], recent);
    const project = { ...recent, groupBy: 'project' } as const;
    const groups = organizeSessions(view.regular, project);
    expect(groups).toEqual(organizeSessions(baseline, project));
    expect(groups[1].sessions.slice(0, GROUP_PREVIEW_COUNT)).toEqual(conversations);
    expect(view.regular.some((s) => s.unread)).toBe(false);
    expect(checks.open).toBe(false);
    expect(view.byFolderId.get(checks.id)).toEqual([...runs].reverse());
    const found = filterSessions(view.search, { search: 'run-0' });
    expect(found).toHaveLength(1);
    expect(found[0]).toBe(runs[0]);
    expect(found[0]).toMatchObject(docs);
    const restored = deriveSmartFolders(eligible, [], recent);
    expect(restored.regular).toEqual(view.search);
    const restoredGroups = organizeSessions(restored.regular, project);
    expect(restoredGroups).toEqual(organizeSessions(eligible, project));
    expect(restoredGroups.map((g) => g.label)).toEqual(['Website', 'Docs']);
    expect(restored.regular).toHaveLength(10);
  });
});

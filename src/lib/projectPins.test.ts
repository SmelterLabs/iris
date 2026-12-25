import { describe, expect, it, vi } from 'vitest';
import type { DirListing } from './fileExplorer';
import { addPin, canPin, findGonePins, parseProjectPins, pinDay, pinOf, pinsForProject, removePin } from './projectPins';
import type { AgentConfig, ProjectConfig, ProjectPin } from './types';

const agents = [
  { id: 'agent-alpha', hostId: 'host-local', name: 'Alpha' },
  { id: 'agent-beta', hostId: 'host-local', name: 'Beta' },
  { id: 'agent-far', hostId: 'host-remote', name: 'Far' },
] as AgentConfig[];
const demo = { name: 'Demo App', path: '/workspace/demo-app' };
const docs = { name: 'Docs', path: '/workspace/demo-app/docs' };
const projects = [{ id: 'demo', ...demo }, { id: 'docs', ...docs }] as ProjectConfig[];
const pin = (id: string, path: string, patch: Partial<ProjectPin> = {}): ProjectPin => ({
  id,
  projectPath: demo.path,
  path,
  agentId: 'agent-alpha',
  agentName: 'Alpha',
  pinnedAt: 1,
  ...patch,
});

describe('pinning', () => {
  it('keeps the full path, the agent and the day, and pins a file once per project', () => {
    const target = { agentId: 'agent-alpha', path: '../notes/Brief.md', base: 'C:\\Work\\Demo' };
    const pins = addPin([], target, demo, agents, 1_700_000_000);
    expect(pins).toMatchObject([
      { projectPath: demo.path, path: 'C:/Work/notes/Brief.md', agentId: 'agent-alpha', agentName: 'Alpha', pinnedAt: 1_700_000_000 },
    ]);
    expect(parseProjectPins(JSON.parse(JSON.stringify(pins)))).toEqual(pins);
    // The same file through another agent of the host, but not on another host.
    const same = { agentId: 'agent-beta', path: 'c:\\work\\notes\\brief.md' };
    expect(pinOf(pins, same, agents)).toBe(pins[0]);
    expect(addPin(pins, same, demo, agents)).toHaveLength(1);
    expect(addPin(pins, { ...same, agentId: 'agent-far' }, demo, agents)).toHaveLength(2);
    // A project inside another one has pins of its own.
    expect(addPin(pins, same, docs, agents)).toHaveLength(2);
    expect(removePin(pins, pins[0].id)).toEqual([]);
  });

  it('refuses a file whose full path is not known', () => {
    expect(canPin({ agentId: 'agent-alpha', path: 'notes.md' })).toBe(false);
    expect(addPin([], { agentId: 'agent-alpha', path: 'notes.md', base: null }, demo, agents)).toEqual([]);
  });

  it('leaves out stored rows that are no pin', () => {
    const good = pin('a', '/workspace/demo-app/a.md');
    expect(parseProjectPins([good, null, 3, { id: 'b' }, { ...good }, { ...good, id: 'c', path: ' ' }])).toEqual([good]);
    expect(parseProjectPins(undefined)).toEqual([]);
  });

  it('shows the pins of one project, newest first', () => {
    const all = [pin('old', '/a', { pinnedAt: 1 }), pin('docs', '/b', { projectPath: docs.path }), pin('new', '/c', { pinnedAt: 9 })];
    expect(pinsForProject(all, demo, projects).map((p) => p.id)).toEqual(['new', 'old']);
    expect(pinsForProject(all, docs, projects).map((p) => p.id)).toEqual(['docs']);
  });

  it('names the day', () => {
    const now = new Date(2026, 11, 25, 9);
    const day = (...date: [number, number, number]) => pinDay(new Date(...date).getTime() / 1000, now);
    expect(day(2026, 11, 25)).toBe('today');
    expect(day(2026, 11, 18)).toContain('18');
    expect(day(2026, 11, 18)).not.toContain('2026');
    expect(day(2025, 11, 18)).toContain('2025');
    expect(pinDay(0, now)).toBe('');
  });
});

describe('files that are gone', () => {
  const listing = (status: string, names: string[] = [], truncated = false) =>
    ({ status, truncated, entries: names.map((name) => ({ name, kind: name.endsWith('/') ? 'folder' : 'file' })) }) as DirListing;

  it('names a file only when its folder says it is not there, reading each folder once', async () => {
    const answers: Record<string, DirListing | Error> = {
      '/p': listing('ok', ['Here.md']),
      '/missing': listing('missing'),
      '/refused': listing('denied'),
      '/off': listing('unreachable'),
      '/old': listing('no_bridge'),
      '/big': listing('ok', [], true),
      '/broken': new Error('no answer'),
    };
    const list = vi.fn(async (_agentId: string, folder: string) => {
      const answer = answers[folder];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const paths = ['/p/here.md', '/p/gone.md', '/missing/a.md', '/refused/a.md', '/off/a.md', '/old/a.md', '/big/a.md', '/broken/a.md'];
    const gone = await findGonePins(paths.map((path) => pin(path, path)), list);
    expect([...gone]).toEqual(expect.arrayContaining(['/p/gone.md', '/missing/a.md']));
    expect(gone.size).toBe(2);
    expect(list).toHaveBeenCalledTimes(7);
  });
});

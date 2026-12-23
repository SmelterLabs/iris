import { describe, expect, it } from 'vitest';
import { hiddenSessionTest, unconfiguredFolders } from './hiddenProjects';
import type { AgentConfig, HiddenProject, ProjectConfig } from './types';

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

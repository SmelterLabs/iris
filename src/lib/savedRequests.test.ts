import { describe, expect, it } from 'vitest';
import {
  IDEAS,
  SAVED_REQUEST_NAME_MAX,
  addRequest,
  filledDraft,
  moveRequest,
  parseSavedRequests,
  removeRequest,
  renameRequest,
  requestLabel,
  requestProject,
  requestsForProject,
} from './savedRequests';
import type { AgentConfig, ProjectConfig, SavedRequest } from './types';

const projects = [
  { id: 'demo', name: 'Demo App', path: '/workspace/demo-app' },
  { id: 'docs', name: 'Docs', path: '/workspace/demo-app/docs' },
] as ProjectConfig[];
const agents = [{ id: 'agent-alpha', defaultProject: '/workspace/demo-app' }] as AgentConfig[];
const chat = (cwd: string | null, gitRepoRoot: string | null = null, projectName = 'Unassigned', agentId = 'other') => ({
  cwd,
  gitRepoRoot,
  projectName,
  agentId,
});
const project = (...args: Parameters<typeof chat>) => requestProject(chat(...args), projects, agents);

describe('which project a chat belongs to', () => {
  it('goes by the configured folder, then the repository, then the folder, then the agent', () => {
    expect(project('/workspace/demo-app/src')).toEqual({ name: 'Demo App', path: '/workspace/demo-app' });
    expect(project('/workspace/demo-app/docs/guide')).toEqual({ name: 'Docs', path: '/workspace/demo-app/docs' });
    expect(project('/work/tool/src', '/work/tool')).toEqual({ name: 'tool', path: '/work/tool' });
    expect(project('/work/notes')).toEqual({ name: 'notes', path: '/work/notes' });
    expect(project(null, null, 'Demo App', 'agent-alpha')).toEqual({ name: 'Demo App', path: '/workspace/demo-app' });
    expect(project(null)).toBeNull();
  });

  it('offers its own requests and those for every project, and no others', () => {
    const all: SavedRequest[] = [
      { id: 'every', text: 'a' },
      { id: 'demo', text: 'b', projectPath: '/workspace/demo-app' },
      { id: 'docs', text: 'c', projectPath: '/workspace/demo-app/docs' },
      { id: 'tool', text: 'd', projectPath: '/work/tool' },
    ];
    const ids = (cwd: string | null) => requestsForProject(all, project(cwd), projects).map((r) => r.id);
    expect(ids('\\workspace\\demo-app\\')).toEqual(['every', 'demo']);
    expect(ids('/workspace/demo-app/docs')).toEqual(['every', 'docs']);
    // A new chat does not know its repository yet.
    expect(ids('/work/tool/src')).toEqual(['every', 'tool']);
    expect(ids('/work/toolbox')).toEqual(['every']);
    expect(ids(null)).toEqual(['every']);
  });
});

describe('the list', () => {
  it('reads what was stored and leaves out rows that are no request', () => {
    const good = [
      { id: 'a', text: 'One\ntwo', name: 'Name', projectPath: '/work' },
      { id: 'b', text: 'Three' },
    ];
    expect(parseSavedRequests([...good, null, 4, { id: 'c' }, { id: 'd', text: ' ' }, { id: 'a', text: 'again' }])).toEqual(good);
    expect(parseSavedRequests(undefined)).toEqual([]);
  });

  it('adds plain text at the end, once per project', () => {
    let list = addRequest([], '  Check the build\n', null);
    expect(list).toEqual([{ id: expect.any(String), text: 'Check the build' }]);
    list = addRequest(list, 'Check the build', null);
    expect(list).toHaveLength(1);
    list = addRequest(list, 'Check the build', '/work');
    expect(list[1]).toEqual({ id: expect.any(String), text: 'Check the build', projectPath: '/work' });
    expect(list[0].id).not.toBe(list[1].id);
    expect(addRequest(list, '   ', null)).toHaveLength(2);
  });

  it('renames, and an empty name brings the first line back', () => {
    const list = [{ id: 'a', text: 'First  line\nsecond' }];
    expect(requestLabel(list[0])).toBe('First line');
    const named = renameRequest(list, 'a', '  Weekly   check ');
    expect(requestLabel(named[0])).toBe('Weekly check');
    expect(named[0].text).toBe(list[0].text);
    expect(renameRequest(named, 'a', ' ')).toEqual(list);
    expect(requestLabel({ id: 'b', text: 'x'.repeat(500) })).toHaveLength(SAVED_REQUEST_NAME_MAX);
  });

  it('moves among the shown requests and leaves those of other projects in place', () => {
    const list: SavedRequest[] = [
      { id: 'a', text: 'a' },
      { id: 'elsewhere', text: 'b', projectPath: '/x' },
      { id: 'c', text: 'c' },
    ];
    const shown = [list[0], list[2]];
    const ids = (rows: SavedRequest[]) => rows.map((r) => r.id);
    expect(ids(moveRequest(list, shown, 'c', -1))).toEqual(['c', 'elsewhere', 'a']);
    expect(ids(moveRequest(list, shown, 'a', -1))).toEqual(['a', 'elsewhere', 'c']);
    expect(ids(removeRequest(list, 'a'))).toEqual(['elsewhere', 'c']);
  });
});

it('fills an empty box, replaces an untouched fill and never replaces typed text', () => {
  const old = filledDraft(' \n', null, 'Old');
  expect(old.draft).toBe('Old');
  expect(filledDraft('Old', old, 'New').draft).toBe('New');
  expect(filledDraft('Old, edited', old, 'New').draft).toBe('Old, edited\n\nNew');
  // A second click swaps the request and keeps the words above it.
  const below = filledDraft('My words', null, 'Old');
  expect(filledDraft(below.draft, below, 'New').draft).toBe('My words\n\nNew');
  expect(IDEAS).toHaveLength(3);
});

import { afterEach, describe, expect, it } from 'vitest';
import { subagentInspection } from './subagentInspection.svelte';

afterEach(() => {
  subagentInspection.bindSession(null);
});

describe('subagentInspection', () => {
  it('inspects a worker, swaps to another and clears on a second click', () => {
    expect(subagentInspection.inspectedId).toBeNull();
    expect(subagentInspection.toggle('sub-a')).toBe('sub-a');
    expect(subagentInspection.isInspected('sub-a')).toBe(true);
    expect(subagentInspection.toggle('sub-b')).toBe('sub-b');
    expect(subagentInspection.isInspected('sub-a')).toBe(false);
    expect(subagentInspection.toggle('sub-b')).toBeNull();
    expect(subagentInspection.inspectedId).toBeNull();
  });

  it('can be set and cleared directly by any surface', () => {
    subagentInspection.select('sub-a');
    expect(subagentInspection.inspectedId).toBe('sub-a');
    subagentInspection.select(null);
    expect(subagentInspection.inspectedId).toBeNull();
    subagentInspection.select('sub-b');
    subagentInspection.clear();
    expect(subagentInspection.inspectedId).toBeNull();
  });

  it('belongs to one chat: another chat starts with none inspected', () => {
    subagentInspection.bindSession('agent-alpha::session-1');
    subagentInspection.select('sub-a');
    subagentInspection.bindSession('agent-alpha::session-1');
    expect(subagentInspection.inspectedId).toBe('sub-a');
    subagentInspection.bindSession('agent-alpha::session-2');
    expect(subagentInspection.sessionKey).toBe('agent-alpha::session-2');
    expect(subagentInspection.inspectedId).toBeNull();
  });

  it('queues and hands out steer, reply, and stop commands once for the target worker', () => {
    subagentInspection.request('sub-b', 'reply');
    expect(subagentInspection.inspectedId).toBe('sub-b');
    expect(subagentInspection.command).toEqual({ subagentId: 'sub-b', kind: 'reply' });
    expect(subagentInspection.takeCommand('sub-a')).toBeNull();
    expect(subagentInspection.takeCommand('sub-b')).toBe('reply');
    expect(subagentInspection.command).toBeNull();

    subagentInspection.request('sub-a', 'reply');
    subagentInspection.select('sub-b');
    expect(subagentInspection.command).toBeNull();
  });
});

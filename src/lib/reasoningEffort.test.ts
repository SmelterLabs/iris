import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REASONING_EFFORT,
  REASONING_EFFORT_LEVELS,
  SESSION_EFFORT_LIMIT,
  forgetSessionEffort,
  parseReasoningEffort,
  parseSessionEfforts,
  rememberSessionEffort,
  resolveReasoningEffort,
  type SessionEfforts,
} from './reasoningEffort';

describe('reasoning effort levels', () => {
  it('offers four levels, none of which means "no choice"', () => {
    expect(REASONING_EFFORT_LEVELS.map((lvl) => [lvl.value, lvl.label])).toEqual([
      ['none', 'Off'],
      ['low', 'Low'],
      ['medium', 'Med'],
      ['high', 'High'],
    ]);
    expect(REASONING_EFFORT_LEVELS.every((lvl) => lvl.value.length > 0)).toBe(true);
  });

  it('defaults to medium', () => {
    expect(DEFAULT_REASONING_EFFORT).toBe('medium');
  });

  it('reads a value without a level as medium', () => {
    for (const value of [undefined, null, '', '   ', 'default', 'extreme', 3, {}]) {
      expect(parseReasoningEffort(value)).toBeUndefined();
      expect(resolveReasoningEffort(value)).toBe('medium');
    }
  });

  it('keeps every value that names a level', () => {
    for (const { value } of REASONING_EFFORT_LEVELS) {
      expect(resolveReasoningEffort(value)).toBe(value);
    }
    expect(resolveReasoningEffort(' High ')).toBe('high');
  });
});

describe('levels remembered per session', () => {
  it('remembers a level and replaces it with a later one', () => {
    let efforts: SessionEfforts = {};
    efforts = rememberSessionEffort(efforts, 'agent-alpha:sess-1', 'high');
    efforts = rememberSessionEffort(efforts, 'agent-alpha:sess-2', 'none');
    expect(efforts).toEqual({ 'agent-alpha:sess-1': 'high', 'agent-alpha:sess-2': 'none' });
    efforts = rememberSessionEffort(efforts, 'agent-alpha:sess-1', 'low');
    expect(efforts['agent-alpha:sess-1']).toBe('low');
  });

  it('keeps no entry for medium, which is what a session without one reads as', () => {
    const efforts = rememberSessionEffort({ 'agent-alpha:sess-1': 'high' }, 'agent-alpha:sess-1', 'medium');
    expect(efforts).toEqual({});
    expect(resolveReasoningEffort(efforts['agent-alpha:sess-1'])).toBe('medium');
  });

  it('returns the same object when nothing changes', () => {
    const efforts: SessionEfforts = { 'agent-alpha:sess-1': 'high' };
    expect(rememberSessionEffort(efforts, 'agent-alpha:sess-1', 'high')).toBe(efforts);
    expect(rememberSessionEffort(efforts, 'agent-alpha:sess-2', 'medium')).toBe(efforts);
    expect(forgetSessionEffort(efforts, 'agent-alpha:sess-2')).toBe(efforts);
  });

  it('forgets a session', () => {
    expect(forgetSessionEffort({ 'agent-alpha:sess-1': 'high' }, 'agent-alpha:sess-1')).toEqual({});
  });

  it('drops the oldest choices beyond the limit', () => {
    let efforts: SessionEfforts = {};
    for (let i = 0; i < SESSION_EFFORT_LIMIT + 2; i += 1) {
      efforts = rememberSessionEffort(efforts, `agent-alpha:sess-${i}`, 'high');
    }
    expect(Object.keys(efforts).length).toBe(SESSION_EFFORT_LIMIT);
    expect('agent-alpha:sess-0' in efforts).toBe(false);
    expect('agent-alpha:sess-2' in efforts).toBe(true);
  });

  it('reads stored levels defensively', () => {
    expect(parseSessionEfforts(null)).toEqual({});
    expect(parseSessionEfforts(['high'])).toEqual({});
    expect(
      parseSessionEfforts({
        'agent-alpha:sess-1': 'high',
        'agent-alpha:sess-2': 'medium',
        'agent-alpha:sess-3': '',
        'agent-alpha:sess-4': 'unknown',
        'agent-alpha:sess-5': 'none',
      }),
    ).toEqual({ 'agent-alpha:sess-1': 'high', 'agent-alpha:sess-5': 'none' });
  });
});

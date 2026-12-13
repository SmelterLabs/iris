import { describe, expect, it } from 'vitest';
import {
  extractSlashQuery,
  filterSlashItems,
  parseBuiltinCommand,
} from './slashCommands';
import type { SkillInfo } from './types';

const SKILLS: SkillInfo[] = [
  { name: 'deep-dive', description: 'Thorough multi-source web research', category: 'research' },
  { name: 'quick-reference-guide', description: 'Printable one-page QRG', category: 'docs' },
  { name: 'review', description: 'Fast single-perspective review', category: 'analysis' },
];

describe('slashCommands', () => {
  it('extracts active slash query only before whitespace', () => {
    expect(extractSlashQuery('/')).toBe('');
    expect(extractSlashQuery('/deep')).toBe('deep');
    expect(extractSlashQuery('/deep-dive topic')).toBeNull();
    expect(extractSlashQuery('hello /deep')).toBeNull();
  });

  it('filters built-in commands and live skills with fuzzy matching', () => {
    const exact = filterSlashItems('mod', SKILLS);
    expect(exact[0].name).toBe('model');
    expect(exact[0].kind).toBe('command');

    const skillMatch = filterSlashItems('dd', SKILLS);
    expect(skillMatch.some((x) => x.name === 'deep-dive')).toBe(true);

    const descMatch = filterSlashItems('printable', SKILLS);
    expect(descMatch[0].name).toBe('quick-reference-guide');
  });

  it('parses built-in commands while passing agent skills through', () => {
    expect(parseBuiltinCommand('/new')).toEqual({ command: 'new' });
    expect(parseBuiltinCommand('/model')).toEqual({ command: 'model' });
    expect(parseBuiltinCommand('/fork')).toEqual({ command: 'fork' });
    expect(parseBuiltinCommand('/stop')).toEqual({ command: 'stop' });
    expect(parseBuiltinCommand('/title Better Name')).toEqual({
      command: 'title',
      title: 'Better Name',
    });
    expect(parseBuiltinCommand('/deep-dive quantum')).toBeNull();
  });

  it('offers /clear as a built-in command', () => {
    expect(parseBuiltinCommand('/clear')).toEqual({ command: 'clear' });
    expect(parseBuiltinCommand('/CLEAR now')).toEqual({ command: 'clear' });
    const found = filterSlashItems('clear', SKILLS);
    expect(found[0]).toMatchObject({ kind: 'command', name: 'clear', usage: '/clear' });
    expect(found[0].description).toContain('earlier messages stay visible');
  });
});

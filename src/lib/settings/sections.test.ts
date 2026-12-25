import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS_SECTION_ID,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  findSettingsSection,
  listSettingsSections,
  neighbourSettingsSectionId,
} from './sections';
import {
  DENSITY_OPTIONS,
  GROUP_BY_OPTIONS,
  ORDER_BY_OPTIONS,
  REVERSE_ORDER_OPTIONS,
  formatBuildCommit,
  formatBuildStamp,
} from './options';

describe('settings section registry', () => {
  it('lists the sections in display order', () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toEqual([
      'appearance',
      'sidebar',
      'new-session',
      'shortcuts',
      'about',
      'agents',
      'agent-settings',
      'voice',
      'models-providers',
      'accounts',
      'hosts',
      'sandboxes',
    ]);
    expect(SETTINGS_SECTIONS.map((s) => s.label)).toEqual([
      'Appearance',
      'Sidebar',
      'New session defaults',
      'Keyboard shortcuts',
      'About',
      'Agents & projects',
      'Agent models',
      'Voice',
      'Models & providers',
      'Accounts',
      'Hosts & gateways',
      'Sandboxes',
    ]);
  });

  it('keeps the sections of each heading together, in the order of the headings', () => {
    const headings = listSettingsSections(true).map((s) => s.group);
    expect(headings.filter((group, i) => group !== headings[i - 1])).toEqual([...SETTINGS_GROUPS]);
  });

  it('lists Web and mobile access in the desktop app only', () => {
    // These tests run outside the desktop app, as the browser client does.
    expect(SETTINGS_SECTIONS).toEqual(listSettingsSections(false));
    const shown = listSettingsSections(true);
    expect(shown.length).toBe(SETTINGS_SECTIONS.length + 1);
    const at = shown.findIndex((s) => s.id === 'web-access');
    expect(shown[at].label).toBe('Web and mobile access');
    expect(shown[at - 1].id).toBe('hosts');
    expect(shown.filter((s) => s.id !== 'web-access')).toEqual(SETTINGS_SECTIONS);
  });

  it('gives every section a unique id, a label, a summary and a component', () => {
    const all = listSettingsSections(true);
    const ids = all.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of all) {
      expect(section.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(section.label.trim()).not.toBe('');
      expect(section.summary.trim()).not.toBe('');
      expect(typeof section.component).toBe('function');
    }
  });

  it('gives every section its own component', () => {
    const components = listSettingsSections(true).map((s) => s.component);
    expect(new Set(components).size).toBe(components.length);
  });

  it('opens on the first section by default', () => {
    expect(DEFAULT_SETTINGS_SECTION_ID).toBe('appearance');
    expect(findSettingsSection(DEFAULT_SETTINGS_SECTION_ID)).toBe(SETTINGS_SECTIONS[0]);
  });

  it('finds a section by id and falls back to the first for unknown ids', () => {
    expect(findSettingsSection('about').label).toBe('About');
    expect(findSettingsSection('no-such-section')).toBe(SETTINGS_SECTIONS[0]);
    expect(findSettingsSection(null)).toBe(SETTINGS_SECTIONS[0]);
    expect(findSettingsSection(undefined)).toBe(SETTINGS_SECTIONS[0]);
  });

  it('steps between neighbouring sections and wraps at both ends', () => {
    expect(neighbourSettingsSectionId('appearance', 1)).toBe('sidebar');
    expect(neighbourSettingsSectionId('about', 1)).toBe('agents');
    expect(neighbourSettingsSectionId('appearance', -1)).toBe('sandboxes');
    expect(neighbourSettingsSectionId('sandboxes', 1)).toBe('appearance');
    expect(neighbourSettingsSectionId('agents', 1)).toBe('agent-settings');
    expect(neighbourSettingsSectionId('no-such-section', 1)).toBe('sidebar');
  });
});

describe('settings option lists', () => {
  it('covers every stored value of the sidebar and density preferences', () => {
    expect(GROUP_BY_OPTIONS.map((o) => o.value)).toEqual([
      'updated',
      'project',
      'status',
      'agent',
      'none',
    ]);
    expect(ORDER_BY_OPTIONS.map((o) => o.value)).toEqual([
      'updated',
      'created',
      'status',
      'title',
      'project',
      'agent',
    ]);
    expect(REVERSE_ORDER_OPTIONS.map((o) => o.value)).toEqual(['desc', 'asc']);
    expect(DENSITY_OPTIONS.map((o) => o.value)).toEqual(['comfortable', 'compact']);
  });

  it('shows missing build stamps as not available', () => {
    expect(formatBuildStamp('unstamped')).toBe('Not available');
    expect(formatBuildStamp('')).toBe('Not available');
    expect(formatBuildStamp(undefined)).toBe('Not available');
    expect(formatBuildStamp('2026-01-01T00:00:00Z')).toBe('2026-01-01T00:00:00Z');
  });

  it('shortens a full commit id and leaves other values alone', () => {
    expect(formatBuildCommit('aaaa1111bbbb2222cccc3333dddd4444eeee5555')).toBe('aaaa1111bbbb');
    expect(formatBuildCommit('aaaa1111bbbb')).toBe('aaaa1111bbbb');
    expect(formatBuildCommit('unstamped')).toBe('Not available');
  });
});

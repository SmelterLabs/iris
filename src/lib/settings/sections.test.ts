import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SETTINGS_SECTION_ID,
  SETTINGS_GROUPS,
  SETTINGS_SECTIONS,
  SETTINGS_SECTION_ALIASES,
  STATUS_SECTION,
  findSettingsSection,
  listSettingsSections,
  neighbourSettingsSectionId,
  resolveSettingsSectionId,
} from './sections';
import {
  DENSITY_OPTIONS,
  GROUP_BY_OPTIONS,
  ORDER_BY_OPTIONS,
  REVERSE_ORDER_OPTIONS,
  formatBuildCommit,
  formatBuildStamp,
} from './options';

/** Every non-test, non-dev source file under `src/`, for verifying every Settings link id. */
const APP_SOURCES = Object.entries(
  import.meta.glob<string>(['../../**/*.{ts,svelte}', '!../../**/*.test.ts', '!../../dev/**'], {
    query: '?raw',
    import: 'default',
    eager: true,
  }),
);

describe('settings section registry', () => {
  it('lists the sections in display order with Shortcuts and About at the foot', () => {
    expect(SETTINGS_SECTIONS.map((s) => s.id)).toEqual([
      'appearance',
      'chat',
      'sidebar',
      'notifications',
      'agents',
      'projects',
      'models',
      'providers',
      'gateways',
      'sandboxes',
      'shortcuts',
      'about',
    ]);
    expect(SETTINGS_SECTIONS.map((s) => s.label)).toEqual([
      'Appearance',
      'Chat',
      'Sidebar',
      'Notifications',
      'Agents',
      'Projects',
      'Models',
      'Providers & accounts',
      'Gateways',
      'Sandboxes',
      'Keyboard shortcuts',
      'Updates & about',
    ]);
  });

  it('keeps the sections of each heading together, with footer pages last', () => {
    const all = listSettingsSections(true);
    const grouped = all.filter((s) => s.group !== null);
    const footer = all.filter((s) => s.group === null);
    const headings = grouped.map((s) => s.group);
    expect(headings.filter((group, i) => group !== headings[i - 1])).toEqual([...SETTINGS_GROUPS]);
    expect(footer.map((s) => s.id)).toEqual(['shortcuts', 'about']);
    expect(all.slice(-footer.length)).toEqual(footer);
  });

  it('lists Phone & web in the desktop app only', () => {
    // These tests run outside the desktop app, as the browser client does.
    expect(SETTINGS_SECTIONS).toEqual(listSettingsSections(false));
    const shown = listSettingsSections(true);
    expect(shown.length).toBe(SETTINGS_SECTIONS.length + 1);
    const at = shown.findIndex((s) => s.id === 'phone-web');
    expect(shown[at].label).toBe('Phone & web');
    expect(shown[at - 1].id).toBe('gateways');
    expect(shown.filter((s) => s.id !== 'phone-web')).toEqual(SETTINGS_SECTIONS);
  });

  it('gives every section a unique id, an icon, a label, a summary and a component', () => {
    const all = listSettingsSections(true);
    const ids = all.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const section of all) {
      expect(section.id).toMatch(/^[a-z][a-z0-9-]*$/);
      expect(section.icon.trim()).not.toBe('');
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
    expect(findSettingsSection('about').label).toBe('Updates & about');
    expect(findSettingsSection('new-session').id).toBe('chat');
    expect(findSettingsSection('agent-settings').id).toBe('models');
    expect(findSettingsSection('voice').id).toBe('agents');
    expect(findSettingsSection('models-providers').id).toBe('providers');
    expect(findSettingsSection('accounts').id).toBe('providers');
    expect(findSettingsSection('hosts').id).toBe('gateways');
    expect(findSettingsSection('web-access', listSettingsSections(true)).id).toBe('phone-web');
    expect(findSettingsSection('no-such-section')).toBe(SETTINGS_SECTIONS[0]);
    expect(findSettingsSection(null)).toBe(SETTINGS_SECTIONS[0]);
    expect(findSettingsSection(undefined)).toBe(SETTINGS_SECTIONS[0]);
  });

  it('steps between neighbouring sections and wraps at both ends', () => {
    expect(neighbourSettingsSectionId('appearance', 1)).toBe('chat');
    expect(neighbourSettingsSectionId('chat', 1)).toBe('sidebar');
    expect(neighbourSettingsSectionId('new-session', 1)).toBe('sidebar');
    expect(neighbourSettingsSectionId('notifications', 1)).toBe('agents');
    expect(neighbourSettingsSectionId('sandboxes', 1)).toBe('shortcuts');
    expect(neighbourSettingsSectionId('shortcuts', 1)).toBe('about');
    expect(neighbourSettingsSectionId('about', 1)).toBe('appearance');
    expect(neighbourSettingsSectionId('appearance', -1)).toBe('about');
    expect(neighbourSettingsSectionId('agents', 1)).toBe('projects');
    expect(neighbourSettingsSectionId('agent-settings', 1)).toBe('providers');
    expect(neighbourSettingsSectionId('no-such-section', 1)).toBe('chat');
  });
});

describe('settings section aliases and app links', () => {
  it('resolves single-hop and chained aliases and guards against cycles', () => {
    const aliases = {
      'old-accounts': 'providers',
      'very-old-accounts': 'old-accounts',
      'loop-a': 'loop-b',
      'loop-b': 'loop-a',
    };
    expect(resolveSettingsSectionId('old-accounts', aliases)).toBe('providers');
    expect(resolveSettingsSectionId('very-old-accounts', aliases)).toBe('providers');
    expect(findSettingsSection('old-accounts', SETTINGS_SECTIONS, aliases).id).toBe('providers');
    expect(findSettingsSection('very-old-accounts', SETTINGS_SECTIONS, aliases).id).toBe('providers');
    expect(resolveSettingsSectionId('loop-a', aliases)).toBe('loop-a');
    expect(findSettingsSection('loop-a', SETTINGS_SECTIONS, aliases)).toBe(SETTINGS_SECTIONS[0]);
    expect(resolveSettingsSectionId(null, aliases)).toBeNull();
  });

  it('points every entry in SETTINGS_SECTION_ALIASES at a real section', () => {
    const validIds = new Set([...listSettingsSections(true).map((s) => s.id), STATUS_SECTION.id]);
    for (const [oldId, targetId] of Object.entries(SETTINGS_SECTION_ALIASES)) {
      const resolved = resolveSettingsSectionId(oldId);
      expect(resolved, `${oldId} -> ${targetId}`).not.toBeNull();
      expect(validIds.has(resolved!), `${oldId} resolves to ${resolved}`).toBe(true);
    }
  });

  it('resolves every Settings page id linked from anywhere in the app', () => {
    const validIds = new Set([...listSettingsSections(true).map((s) => s.id), STATUS_SECTION.id]);
    const linkedIds = new Map<string, string[]>();
    const patterns = [
      /\b(?:openSettingsSection|openSettings|onOpenSection)\??\.\(?\s*['"]([a-z][a-z0-9-]*)['"]\s*\)/g,
      /\b(?:openSettingsSection|openSettings|onOpenSection)\(\s*['"]([a-z][a-z0-9-]*)['"]\s*\)/g,
      /\bcard\(\s*'[^']+'\s*,\s*\w+\s*,\s*'[^']+'\s*,\s*'([a-z][a-z0-9-]*)'\s*\)/g,
    ];

    for (const [file, source] of APP_SOURCES) {
      for (const pattern of patterns) {
        for (const match of source.matchAll(pattern)) {
          const id = match[1];
          const files = linkedIds.get(id) ?? [];
          if (!files.includes(file)) files.push(file);
          linkedIds.set(id, files);
        }
      }
    }

    // Sanity check that the scanner finds the real links across the app.
    for (const expected of ['agent-settings', 'agents', 'hosts', 'accounts', 'about', 'models-providers', 'sandboxes']) {
      expect(linkedIds.has(expected), `expected app link to "${expected}"`).toBe(true);
    }

    for (const [id, files] of linkedIds) {
      const resolved = resolveSettingsSectionId(id);
      expect(
        resolved !== null && validIds.has(resolved),
        `Settings link "${id}" (in ${files.join(', ')}) did not resolve to a valid section`,
      ).toBe(true);
    }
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

import { describe, expect, it } from 'vitest';
import { SHORTCUTS } from '../shortcuts';
import { VIEW_LABELS } from './options';
import { STATUS_SECTION, listSettingsSections } from './sections';
import { SETTING_ENTRIES, searchSettings } from './settingsSearch';

const sections = listSettingsSections(true);
const found = (query: string) => searchSettings(query, sections);
const names = (query: string) => found(query).map((r) => r.label);

/** The source of every page (including SandboxForm), with shared view labels written out. */
const sources = Object.fromEntries(
  Object.entries(
    import.meta.glob<string>(['./**/*.svelte', '../components/SandboxForm.svelte'], {
      query: '?raw',
      import: 'default',
      eager: true,
    }),
  ).map(([path, source]) => [
    path,
    source
      .replace(/\{VIEW_LABELS\.(\w+)\}/g, (_, key: keyof typeof VIEW_LABELS) => `"${VIEW_LABELS[key]}"`)
      .replaceAll('&amp;', '&'),
  ]),
);

/** Fields that name or place the thing being added, not settings to look for. */
const NOT_SETTINGS = [
  'Name',
  'New name',
  'Description',
  'Host',
  'Folder',
  'Folder is on',
  'Status',
  'Voice',
];

describe('settings search', () => {
  it('finds a setting and a shortcut by name, with the page each is on', () => {
    const results = found('text size');
    expect(results.slice(0, 2).map((r) => [r.label, r.detail])).toEqual([
      ['Chat text size', 'Appearance'],
      ['Sidebar text size', 'Appearance'],
    ]);
    const larger = results.find((r) => r.label.startsWith('Make the text larger'))!;
    expect(larger).toMatchObject({ kind: 'shortcut', sectionId: 'shortcuts' });
    expect(larger.detail).toMatch(/^Shortcuts · .*=/);
  });

  it('leads to the Status page, and not to settings of a bar that is not there, on a phone', () => {
    const labels = (query: string) => searchSettings(query, [STATUS_SECTION, ...sections]).map((r) => r.label);
    expect(names('status bar')).toContain('Show the status bar');
    expect(labels('status bar')).not.toContain('Show the status bar');
    expect(labels('gpu')[0]).toBe('Status');
  });

  it('finds every page and every shortcut by its own name', () => {
    for (const section of sections) {
      expect(found(section.label)[0]).toMatchObject({ kind: 'page', sectionId: section.id });
    }
    for (const { id, description } of SHORTCUTS) {
      expect(found(description).map((r) => r.shortcutId)).toContain(id);
    }
  });

  it('finds settings by other words, by the words in any order and by the keys', () => {
    expect(names('sort')).toEqual(expect.arrayContaining(['Ordering', 'Order']));
    expect(names('size  CHAT')[0]).toBe('Chat text size');
    expect(names('ctrl+shift+a')).toEqual(['Jump to the next session waiting for approval']);
  });

  it('says when a setting is not always on its page', () => {
    expect(found('gateway address')[0].detail).toBe('Gateways · Edit a gateway');
  });

  it('finds nothing for an empty or unknown query, or on a page that is not listed', () => {
    expect(found('  ')).toEqual([]);
    expect(found('no such setting')).toEqual([]);
    expect(searchSettings('pair a device', listSettingsSections(false))).toEqual([]);
  });

  it('gives every result its own key', () => {
    const keys = found('e').map((r) => r.key);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('finds every previously missed real setting query', () => {
    const cases: Array<[string, string]> = [
      ['add account', 'providers'],
      ['switch account', 'providers'],
      ['launch at login', 'phone-web'],
      ['tailscale', 'phone-web'],
      ['ollama', 'providers'],
      ['mcp', 'models'],
      ['message count', 'appearance'],
      ['hide project', 'projects'],
      ['sandbox url', 'sandboxes'],
    ];
    for (const [query, expectedSection] of cases) {
      const hits = found(query);
      expect(hits.length, `query "${query}" should return at least one result`).toBeGreaterThan(0);
      expect(
        hits.some((r) => r.sectionId === expectedSection),
        `query "${query}" should point to section "${expectedSection}", got ${hits.map((h) => `${h.sectionId}:${h.label}`).join(', ')}`,
      ).toBe(true);
    }
  });

  it('lists every labelled setting of the pages, including forms and Advanced blocks', () => {
    const listed = new Set(SETTING_ENTRIES.map((entry) => entry.label));
    const pages = new Set(sections.map((section) => section.label));
    const missing: string[] = [];
    let seen = 0;
    for (const [path, source] of Object.entries(sources)) {
      for (const [, label] of source.matchAll(/<(?:SettingRow|WorkspaceField)\s+[^>]*\blabel="([^"{]+)"/g)) {
        seen += 1;
        const name = label.replace(/ \(.*\)$/, '');
        if (!listed.has(name) && !pages.has(name) && !NOT_SETTINGS.includes(name)) {
          missing.push(`${path}: ${label}`);
        }
      }
    }
    expect(seen).toBeGreaterThan(35);
    expect(missing).toEqual([]);
  });

  it('lists only settings that a page has, on pages that exist', () => {
    const text = Object.values(sources).join('\n').replace(/\s+/g, ' ');
    const ids = sections.map((section) => section.id);
    for (const { section, label } of SETTING_ENTRIES) {
      expect(ids).toContain(section);
      const name = label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      expect(text, label).toMatch(new RegExp(`["> ]${name}(?: \\([^)]*\\))? ?["<]`));
    }
  });
});

import { SHORTCUTS, detectPlatform, shortcutLabel, type ShortcutId } from '../shortcuts';
import type { SettingsSection } from './sections';

/**
 * What the search box of Settings finds: the pages, the single settings on them and the
 * keyboard shortcuts. Shortcuts come from their registry. The settings are listed here,
 * because a page is only built while it is open; `settingsSearch.test.ts` fails when a
 * labelled setting on a page is missing from this list or a label here is on no page.
 */
interface SettingEntry {
  /** Id of the page in the registry. */
  section: string;
  /** The setting's name exactly as its page shows it, without a trailing "(optional)". */
  label: string;
  /** Other words people may type for it. */
  words?: string;
  /** Where or when the page shows it, for a setting that is not simply there. */
  where?: string;
  /** About the status bar, which a phone has as the page Status instead. */
  bar?: true;
}

/** Other words for whole pages. */
const PAGE_WORDS: Record<string, string> = {
  chat: 'new session defaults reading transcript',
  notifications: 'alerts permission sound',
  agents: 'roster profile add edit remove voice calls speech engine preview',
  projects: 'folders hide restore filter',
  models: 'default fallback sub-agent computer use favorites',
  shortcuts: 'keyboard shortcuts keys hotkeys',
  about: 'version build updates',
  status: 'gateway offline update gpu video memory account usage quota cache tokens speed',
  providers: 'sign in login api key accounts priority active credential pool add account switch account ollama local custom',
  gateways: 'hosts server connection health add bridge plugin version gateway key access token',
  'phone-web': 'web mobile access phone tablet browser remote tailscale private address launch at login',
  sandboxes: 'remote browser docker add test connection sandbox url',
};

const WHEN_ON = 'once it is on';

export const SETTING_ENTRIES: readonly SettingEntry[] = [
  { section: 'appearance', label: 'Theme', words: 'dark light mode system dusk morning colour color' },
  { section: 'appearance', label: 'Menu transparency', words: 'glass solid contrast' },
  { section: 'appearance', label: 'Chat width', words: 'narrow comfortable wide full column' },
  { section: 'appearance', label: 'Chat text size', words: 'font zoom larger smaller' },
  { section: 'appearance', label: 'Sidebar text size', words: 'font zoom larger smaller' },
  { section: 'appearance', label: 'App text size', words: 'font zoom larger smaller interface menus settings rail status bar' },
  { section: 'appearance', label: 'Usage source', words: 'account usage limits quota subscription percent', bar: true },
  { section: 'appearance', label: 'Show the status bar', words: 'status bar bottom line', bar: true },
  {
    section: 'appearance',
    label: 'What it shows',
    words: 'status bar prompt cache turn tokens tokens per second message count gpu video memory account usage quota commits behind hermes version iris version',
    where: 'Status bar',
    bar: true,
  },

  { section: 'chat', label: 'Agent activity', words: 'activity detail tool calls reasoning folded open compact expanded hidden' },
  { section: 'chat', label: 'Message times', words: 'show message timestamps time date' },
  { section: 'chat', label: 'Token count on replies', words: 'show message usage tokens' },
  { section: 'chat', label: 'Start with agent', words: 'default host gateway agent new session' },
  { section: 'chat', label: 'Start in project', words: 'default project folder new session' },
  { section: 'chat', label: 'Show ideas', words: 'ideas in a new chat starters suggestions' },
  { section: 'chat', label: 'Name sessions for me', words: 'auto-name automatic title' },
  { section: 'chat', label: 'Model that writes the names', words: 'naming model title' },
  { section: 'chat', label: 'Continue interrupted sessions', words: 'resume active sessions after restarts' },

  { section: 'sidebar', label: 'Grouping', words: 'group sessions by date' },
  { section: 'sidebar', label: 'Ordering', words: 'sort sessions by title sorting' },
  { section: 'sidebar', label: 'Order', words: 'reverse order sort direction ascending descending oldest newest a to z' },
  { section: 'sidebar', label: 'Project order', words: 'sort manual as i arranged them most recent first' },
  { section: 'sidebar', label: 'Session list density', words: 'compact comfortable rows' },
  { section: 'sidebar', label: 'Open the sidebar on', words: 'agent shown at startup filter' },
  { section: 'sidebar', label: 'Smart Folders', words: 'title rules' },

  { section: 'notifications', label: 'Alerts on this device', words: 'notifications blocked permission test' },
  { section: 'notifications', label: 'Alert when an agent needs you', words: 'notifications approval question' },
  { section: 'notifications', label: 'Alert when long work finishes', words: 'notifications done completed' },
  { section: 'notifications', label: 'Alert when work fails', words: 'notifications failure error' },

  { section: 'about', label: 'Iris app', words: 'version build commit date' },
  { section: 'about', label: 'Updates', words: 'check for updates status' },
  { section: 'about', label: 'Update channel', words: 'stable main release' },
  { section: 'about', label: 'Configuration file', words: 'config folder path' },
  { section: 'about', label: 'Diagnostics', words: 'copy log support bug report' },
  { section: 'about', label: 'Old Browser tab data', words: 'delete', where: 'while any is left' },

  { section: 'agents', label: 'Gateway', words: 'host agent', where: 'Agent details' },
  { section: 'agents', label: 'Color', words: 'agent colour', where: 'Agent details' },
  { section: 'agents', label: 'Hermes profile', where: 'Agent details' },
  { section: 'agents', label: 'Default project', words: 'folder', where: 'Agent details' },
  {
    section: 'agents',
    label: 'How sub-agents pick a model',
    words: 'subagent routing delegation iris_models @model',
    where: 'Agent models · Advanced',
  },
  {
    section: 'agents',
    label: 'Computer use tools',
    words: 'browser desktop mcp servers',
    where: 'Agent models · Advanced',
  },
  { section: 'agents', label: 'Engine', words: 'voice calls gpt-live grok gemini automatic chained', where: 'Agent voice' },
  { section: 'agents', label: 'Credential', words: 'voice subscription api key sign-in', where: 'Agent voice' },
  { section: 'agents', label: 'Model', words: 'voice gemini live newer', where: 'Agent voice' },
  { section: 'agents', label: 'Voice', words: 'calls speech preview', where: 'Agent voice' },

  { section: 'projects', label: 'Default agent', where: 'Edit a project' },
  { section: 'projects', label: 'Hidden projects', words: 'restore removed hide project', where: 'while any is hidden' },

  { section: 'models', label: 'Default model', words: 'new session reasoning effort' },
  { section: 'models', label: 'Fallback models', words: 'chain' },
  { section: 'models', label: 'Sub-agent model', words: 'subagent delegation reasoning effort routing' },
  {
    section: 'models',
    label: 'Computer use model',
    words: 'browser desktop tools mcp',
    where: 'on gateways that support it',
  },
  { section: 'models', label: 'Favorite models', words: 'favourite star' },

  { section: 'providers', label: 'Signed in', words: 'accounts sign in oauth priority first choice switch account add account' },
  { section: 'providers', label: 'Local and custom', words: 'endpoints base url commands gpu ollama llama lm studio vllm' },
  { section: 'providers', label: 'API base URL', words: 'local custom endpoint ollama llama url', where: 'Add or edit an endpoint' },
  { section: 'providers', label: 'Model ID', words: 'local custom endpoint model', where: 'Add or edit an endpoint' },
  { section: 'providers', label: 'Local commands', words: 'start stop executable arguments gpu exclusivity group conflict port', where: 'Loopback endpoint' },
  { section: 'providers', label: 'Not signed in', words: 'sign in api key' },

  { section: 'gateways', label: 'Gateway address', words: 'host url port', where: 'Edit a gateway' },
  { section: 'gateways', label: 'Gateway key', words: 'access token session token api key password', where: 'Edit a gateway' },
  { section: 'gateways', label: 'Hermes home', words: 'folder', where: 'Edit a local gateway · Advanced' },
  { section: 'gateways', label: 'Gateway restart command', where: 'Edit a local gateway · Advanced' },
  { section: 'gateways', label: 'Restart timeout', words: 'gateway seconds', where: 'Edit a local gateway · Advanced' },
  { section: 'gateways', label: 'Connection mode', words: 'native https remote webapp http api 9120 8642', where: 'Edit a gateway' },

  { section: 'phone-web', label: 'Pair a device', words: 'code qr phone tablet', where: WHEN_ON },
  { section: 'phone-web', label: 'How will you connect?', words: 'private address home network tailscale', where: WHEN_ON },
  { section: 'phone-web', label: 'Paired devices', words: 'rename remove phone tablet' },
  { section: 'phone-web', label: 'Start Iris when I sign in to this computer', words: 'autostart launch at login', where: WHEN_ON },
  { section: 'phone-web', label: 'Port', where: `${WHEN_ON} · Advanced` },

  { section: 'sandboxes', label: 'Address', words: 'sandbox url link http https', where: 'Add or edit a sandbox' },
  { section: 'sandboxes', label: 'Open when an agent uses these tools', words: 'sandbox auto open tools mcp', where: 'Add or edit a sandbox' },
  { section: 'sandboxes', label: 'Close when an agent uses these tools', words: 'sandbox auto close release tools', where: 'Add or edit a sandbox' },
];

/** Words a shortcut's description leaves out. */
const SHORTCUT_WORDS: Partial<Record<ShortcutId, string>> = {
  'app.textSizeIncrease': 'size font zoom',
  'app.textSizeDecrease': 'size font zoom',
  'app.textSizeReset': 'font zoom',
};

export interface SettingsSearchResult {
  /** Unique among the results. */
  key: string;
  kind: 'page' | 'setting' | 'shortcut';
  sectionId: string;
  label: string;
  /** Second line: the page, and where on it. */
  detail: string;
  shortcutId?: ShortcutId;
}

interface Candidate extends SettingsSearchResult {
  haystack: string;
}

function candidates(sections: readonly SettingsSection[]): Candidate[] {
  const found: Candidate[] = [];
  const statusPage = sections.some((section) => section.id === 'status');
  for (const { id, label } of sections) {
    found.push({
      key: `page:${id}`,
      kind: 'page',
      sectionId: id,
      label,
      detail: 'Page',
      haystack: `${label} ${PAGE_WORDS[id] ?? ''}`,
    });
    for (const entry of SETTING_ENTRIES) {
      if (entry.section !== id || (entry.bar && statusPage)) continue;
      found.push({
        key: `setting:${id}:${entry.label}`,
        kind: 'setting',
        sectionId: id,
        label: entry.label,
        detail: entry.where ? `${label} · ${entry.where}` : label,
        haystack: `${entry.label} ${entry.words ?? ''} ${label}`,
      });
    }
  }
  const page = sections.find((section) => section.id === 'shortcuts');
  if (page) {
    const platform = detectPlatform();
    for (const shortcut of SHORTCUTS) {
      const keys = shortcutLabel(shortcut.id, platform);
      found.push({
        key: `shortcut:${shortcut.id}`,
        kind: 'shortcut',
        sectionId: page.id,
        shortcutId: shortcut.id,
        label: shortcut.description,
        detail: `${page.label} · ${keys}`,
        haystack: `${shortcut.description} ${keys} ${SHORTCUT_WORDS[shortcut.id] ?? ''}`,
      });
    }
  }
  return found;
}

/** 0 is best: the name is the query, starts with it, holds every word of it, then the rest. */
function rank(label: string, query: string, words: string[]): number {
  if (label === query) return 0;
  if (label.startsWith(query)) return 1;
  return words.every((word) => label.includes(word)) ? 2 : 3;
}

/**
 * Pages, settings and shortcuts holding every word of `query`, best match first and
 * otherwise in page order with the shortcuts last. An empty query finds nothing.
 */
export function searchSettings(
  query: string,
  sections: readonly SettingsSection[],
): SettingsSearchResult[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return candidates(sections)
    .filter(({ haystack }) => {
      const text = haystack.toLowerCase();
      return words.every((word) => text.includes(word));
    })
    .map(({ haystack: _, ...result }) => ({
      result,
      rank: rank(result.label.toLowerCase(), words.join(' '), words),
    }))
    .sort((a, b) => a.rank - b.rank)
    .map(({ result }) => result);
}

const shown = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim();

const ownText = (el: Element) =>
  [...el.childNodes]
    .filter((node) => node.nodeType === Node.TEXT_NODE)
    .map((node) => node.textContent ?? '')
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();

/** The card or row of a result on its open page, or null when the page does not show it. */
export function findSettingElement(
  page: ParentNode,
  result: SettingsSearchResult,
): HTMLElement | null {
  if (result.shortcutId) {
    return page.querySelector<HTMLElement>(`[data-shortcut-id="${result.shortcutId}"]`);
  }
  for (const el of page.querySelectorAll<HTMLElement>('h2, h3, label, div')) {
    const text = el.childElementCount === 0 ? shown(el) : el.tagName === 'LABEL' ? ownText(el) : '';
    if (!text) continue;
    if (text === result.label || text.startsWith(`${result.label} (`)) {
      return (
        el.closest<HTMLElement>('[data-setting-row]') ??
        el.closest<HTMLElement>('.iris-card') ??
        el.closest<HTMLElement>('[data-setting-group]') ??
        el
      );
    }
  }
  return null;
}

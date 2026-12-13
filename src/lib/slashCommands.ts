import type { SkillInfo } from './types';

export interface SlashItem {
  kind: 'command' | 'skill';
  name: string;
  usage: string;
  description: string;
  category?: string | null;
}

export const BUILTIN_COMMANDS: SlashItem[] = [
  {
    kind: 'command',
    name: 'new',
    usage: '/new',
    description: 'Start a new session (pick agent, project, and model)',
  },
  {
    kind: 'command',
    name: 'model',
    usage: '/model',
    description: 'Switch the model or reasoning effort for this session',
  },
  {
    kind: 'command',
    name: 'fork',
    usage: '/fork',
    description: 'Fork the current session into a new branch',
  },
  {
    kind: 'command',
    name: 'stop',
    usage: '/stop',
    description: 'Stop the currently running turn',
  },
  {
    kind: 'command',
    name: 'title',
    usage: '/title <new title>',
    description: 'Rename the current session',
  },
  {
    kind: 'command',
    name: 'clear',
    usage: '/clear',
    description: 'Clear this session\'s context; earlier messages stay visible',
  },
];

export type ParsedBuiltinCommand =
  | { command: 'new' }
  | { command: 'model' }
  | { command: 'fork' }
  | { command: 'stop' }
  | { command: 'title'; title: string }
  | { command: 'clear' };

/**
 * Extracts the slash query if the composer starts with `/<word>` and has no spaces yet
 * (so typing `/deep-dive explain X` closes the palette once you start typing arguments).
 */
export function extractSlashQuery(draft: string): string | null {
  if (!draft.startsWith('/')) return null;
  if (draft.includes('\n')) return null;
  const after = draft.slice(1);
  if (/\s/.test(after)) return null;
  return after;
}

function fuzzyScore(needle: string, haystack: string): number {
  const n = needle.toLowerCase();
  const h = haystack.toLowerCase();
  if (!n) return 100;
  if (h === n) return 1000;
  if (h.startsWith(n)) return 500 - (h.length - n.length);
  const idx = h.indexOf(n);
  if (idx !== -1) return 250 - idx;

  // Subsequence fuzzy match
  let ni = 0;
  let gap = 0;
  for (let hi = 0; hi < h.length && ni < n.length; hi += 1) {
    if (h[hi] === n[ni]) {
      ni += 1;
    } else if (ni > 0) {
      gap += 1;
    }
  }
  return ni === n.length ? Math.max(10, 120 - gap) : 0;
}

export function filterSlashItems(query: string, skills: SkillInfo[], limit = 16): SlashItem[] {
  const all: SlashItem[] = [
    ...BUILTIN_COMMANDS,
    ...skills.map((s) => ({
      kind: 'skill' as const,
      name: s.name,
      usage: `/${s.name}`,
      description: s.description?.trim() || 'Installed agent skill',
      category: s.category,
    })),
  ];

  const trimmed = query.trim();
  if (!trimmed) {
    return all.slice(0, limit);
  }

  return all
    .map((item) => {
      const nameScore = fuzzyScore(trimmed, item.name);
      const descScore = item.description.toLowerCase().includes(trimmed.toLowerCase()) ? 40 : 0;
      const bonus = item.kind === 'command' && nameScore >= 250 ? 25 : 0;
      return { item, score: Math.max(nameScore, descScore) + bonus };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name))
    .slice(0, limit)
    .map((x) => x.item);
}

/**
 * Checks whether the submitted prompt is a built-in Iris command (`/new`, `/model`, `/fork`,
 * `/stop`, `/title ...`, `/clear`). Skills like `/deep-dive ...` return `null` so they are sent straight
 * to Hermes `/v1/runs`.
 */
export function parseBuiltinCommand(text: string): ParsedBuiltinCommand | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith('/')) return null;

  const [cmdRaw, ...rest] = trimmed.slice(1).split(/\s+/);
  const cmd = (cmdRaw ?? '').toLowerCase();
  const arg = rest.join(' ').trim();

  switch (cmd) {
    case 'new':
      return { command: 'new' };
    case 'model':
      return { command: 'model' };
    case 'fork':
      return { command: 'fork' };
    case 'stop':
      return { command: 'stop' };
    case 'title':
      return arg ? { command: 'title', title: arg } : null;
    case 'clear':
      return { command: 'clear' };
    default:
      return null;
  }
}

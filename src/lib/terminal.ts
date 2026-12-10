/**
 * Terminal tab of the right rail: the parts that need no terminal and no DOM.
 *
 * Which folder a shell starts in, how a sub-tab is named, how selected terminal text
 * becomes a code block in the chat composer, and which theme tokens the terminal's colors
 * come from. Plain TypeScript so it can be unit tested.
 */
import type { SessionSummary } from './types';

/**
 * Whether a gateway address names this computer. A session's folder exists here only when
 * its host does; the same rule as the backend uses for the local gateway.
 */
export function isLocalBaseUrl(url: string | null | undefined): boolean {
  const lower = (url ?? '').trim().toLowerCase();
  const withoutScheme = lower.replace(/^https?:\/\//, '');
  const authority = withoutScheme.split('/')[0] ?? '';
  const host = authority.startsWith('[')
    ? (authority.slice(1).split(']')[0] ?? '')
    : (authority.split(':')[0] ?? '');
  return host === '127.0.0.1' || host === 'localhost' || host === '::1';
}

/**
 * The folder a new shell starts in: the session's working folder (else its repository
 * root) when the session runs on this computer. `null` means the user's home folder, for
 * no session, a session without a folder, and a session on another computer.
 */
export function terminalStartFolder(
  session: Pick<SessionSummary, 'cwd' | 'gitRepoRoot'> | null,
  sessionIsLocal: boolean,
): string | null {
  if (!session || !sessionIsLocal) return null;
  const folder = (session.cwd ?? '').trim() || (session.gitRepoRoot ?? '').trim();
  return folder || null;
}

/** Last part of a folder path, for either kind of separator. */
export function folderName(path: string | null | undefined): string {
  const parts = (path ?? '').split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? '';
}

/**
 * Name of a new sub-tab: the folder's name, or `Shell`, numbered when another open sub-tab
 * already has that name (`demo-app`, `demo-app 2`).
 */
export function terminalTabTitle(folder: string | null | undefined, taken: readonly string[]): string {
  const base = folderName(folder) || 'Shell';
  if (!taken.includes(base)) return base;
  for (let n = 2; ; n += 1) {
    const candidate = `${base} ${n}`;
    if (!taken.includes(candidate)) return candidate;
  }
}

/**
 * Terminal text as a fenced code block. Trailing spaces of each line (a terminal pads
 * selected lines) and blank lines around the text are dropped, and the fence is made longer
 * than any run of backticks inside so the block cannot end early. Empty text gives `''`.
 */
export function fencedCodeBlock(text: string): string {
  const lines = text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''));
  while (lines.length > 0 && lines[0] === '') lines.shift();
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  if (lines.length === 0) return '';
  const body = lines.join('\n');
  const longestRun = Math.max(0, ...(body.match(/`+/g) ?? []).map((run) => run.length));
  const fence = '`'.repeat(Math.max(3, longestRun + 1));
  return `${fence}\n${body}\n${fence}`;
}

/**
 * A composer draft with `block` added at its end, on its own lines, and a new line after it
 * so typing continues below the block.
 */
export function appendBlockToDraft(draft: string, block: string): string {
  if (!block) return draft;
  const before = draft.replace(/\s+$/, '');
  return `${before ? `${before}\n\n` : ''}${block}\n`;
}

/** The colors a terminal is given. The keys are those of an xterm.js theme. */
export const TERMINAL_THEME_TOKENS = {
  background: '--glass-code-bg',
  foreground: '--text',
  cursor: '--accent-ink',
  cursorAccent: '--bg',
  selectionBackground: '--accent-selection',
  selectionInactiveBackground: '--accent-soft',
  scrollbarSliderBackground: '--glass-scrollbar',
  scrollbarSliderHoverBackground: '--glass-scrollbar-hover',
  scrollbarSliderActiveBackground: '--glass-scrollbar-hover',
  black: '--bg',
  red: '--err',
  green: '--ok',
  yellow: '--warn',
  blue: '--info',
  magenta: '--accent',
  cyan: '--hljs-attr',
  white: '--text-muted',
  brightBlack: '--text-dim',
  brightRed: '--err-ink',
  brightGreen: '--ok-ink',
  brightYellow: '--warn-ink',
  brightBlue: '--info-ink',
  brightMagenta: '--accent-ink',
  brightCyan: '--hljs-attr',
  brightWhite: '--ink',
} as const;

export type TerminalThemeKey = keyof typeof TERMINAL_THEME_TOKENS;
export type TerminalTheme = Partial<Record<TerminalThemeKey, string>>;

/**
 * Build the terminal's theme from the page's theme tokens. `readColor` returns the color a
 * token currently resolves to (or `''` when the theme does not define it, in which case the
 * terminal keeps its own default for that key). No color is written here.
 */
export function terminalThemeFrom(readColor: (token: string) => string): TerminalTheme {
  const theme: TerminalTheme = {};
  for (const [key, token] of Object.entries(TERMINAL_THEME_TOKENS)) {
    const color = readColor(token).trim();
    if (color) theme[key as TerminalThemeKey] = color;
  }
  return theme;
}

/** The line a terminal shows after its shell has ended. */
export function exitNotice(exitCode: number | null): string {
  return exitCode === null ? 'Shell ended.' : `Shell ended with exit code ${exitCode}.`;
}

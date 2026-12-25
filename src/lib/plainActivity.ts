/**
 * Plain-language descriptions for background tasks, sub-agent tool activity, and
 * background-process completion notices.
 *
 * Kept free of Svelte and DOM imports so every translation rule is straightforward to unit test.
 * Raw commands and tool arguments remain available on hover or when expanded.
 */
import { trimEndSlashes } from './sessions';
import type { BackgroundTask } from './types';

const MAX_LABEL_CHARS = 72;
const MAX_QUERY_CHARS = 48;
const MAX_NOTICE_CHARS = 180;

/** Pragmas and decoration comments that are code metadata, not human titles. */
const COMMENT_PRAGMA =
  /^(?:!|\s*[-=*_~]{3,}\s*$|\s*(?:noqa|type:|pylint:|ruff:|pyright:|mypy:|eslint-|prettier-|biome-|ts-|coding[:=]|-\*-|fmt:|isort:|pragma:|shellcheck\b))/i;

function clip(text: string, limit: number): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  if (flat.length <= limit) return flat;
  return `${flat.slice(0, limit - 1).trimEnd()}…`;
}

function firstNonEmptyLine(text: string): string {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.replace(/\s+/g, ' ').trim();
    if (trimmed) return trimmed;
  }
  return '';
}

/**
 * Extracts a plain-language title from a leading `# ...` comment line (the same convention
 * used by browser/code step labels). When `requireBody` is true, at least one non-empty line
 * must follow the comment so standalone comments are not treated as labeled commands.
 */
export function extractCommentLabel(
  raw: string | null | undefined,
  options: { requireBody?: boolean } = {},
): string | null {
  if (!raw) return null;
  const lines = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  if (options.requireBody && lines.length < 2) return null;

  const first = lines[0];
  if (!first.startsWith('#')) return null;
  const afterHash = first.slice(1);
  if (COMMENT_PRAGMA.test(afterHash)) return null;

  const cleaned = afterHash.replace(/^#+\s*/, '').replace(/\s+/g, ' ').trim();
  if (!cleaned || !/[\p{L}\p{N}]/u.test(cleaned)) return null;
  return clip(cleaned, MAX_LABEL_CHARS);
}

/** Tokenises one shell segment while keeping quoted substrings intact. */
function tokenizeShell(segment: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let escaped = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && quote !== "'") {
      // Keep Windows drive paths intact (e.g. C:\workspace\script.py) unless escaping a quote/space.
      const next = segment[i + 1];
      if (next === ' ' || next === '"' || next === "'" || next === '\\') {
        escaped = true;
      } else {
        current += ch;
      }
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (current) {
        tokens.push(current);
        current = '';
      }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

/** Splits a command on top-level `&&`, `||`, or `;` while respecting quotes and parentheses. */
function splitShellSegments(command: string): string[] {
  const segments: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  let parenDepth = 0;

  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i];
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== '\\') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      current += ch;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      current += ch;
      continue;
    }
    if (parenDepth === 0 && (ch === ';' || ((ch === '&' || ch === '|') && command[i + 1] === ch))) {
      if (current.trim()) segments.push(current.trim());
      current = '';
      if (ch !== ';') i += 1;
      continue;
    }
    current += ch;
  }
  if (current.trim()) segments.push(current.trim());
  return segments;
}

const SHELL_LOOP_KEYWORDS = new Set(['for', 'while', 'until', 'select']);
const SHELL_CONTROL_KEYWORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'fi',
  'do',
  'done',
  'case',
  'esac',
  'function',
  'in',
  'break',
  'continue',
  'return',
  'exit',
  'true',
  'false',
  ':',
  '[',
  '[[',
  '{',
  '}',
]);

/** Strips leading setup segments (`cd`, `export`, etc.) while keeping the rest intact across lines. */
function stripLeadingSetup(text: string): string {
  let rest = text.trimStart();
  let guard = 0;
  while (rest && guard < 12) {
    guard += 1;
    let quote: '"' | "'" | null = null;
    let parenDepth = 0;
    let sepIndex = -1;
    let sepLen = 0;

    for (let i = 0; i < rest.length; i += 1) {
      const ch = rest[i];
      if (quote) {
        if (ch === quote && rest[i - 1] !== '\\') quote = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        continue;
      }
      if (ch === '(') {
        parenDepth += 1;
        continue;
      }
      if (ch === ')' && parenDepth > 0) {
        parenDepth -= 1;
        continue;
      }
      if (parenDepth > 0) continue;
      if (ch === ';' || ch === '\n') {
        sepIndex = i;
        sepLen = 1;
        break;
      }
      if ((ch === '&' || ch === '|') && rest[i + 1] === ch) {
        sepIndex = i;
        sepLen = 2;
        break;
      }
    }

    if (sepIndex === -1) break;
    const head = rest.slice(0, sepIndex).trim();
    const tokens = tokenizeShell(head);
    if (tokens.length === 0 || isSetupSegment(tokens)) {
      rest = rest.slice(sepIndex + sepLen).trimStart();
      continue;
    }
    break;
  }
  return rest;
}

/**
 * Unwraps a leading shell control-flow construct (`for ...; do <body>; done`,
 * `while ...; do <body>; done`, `until ...; do <body>; done`, or `if ...; then <body>; fi`)
 * so we describe the actual command executed in its body rather than the keyword itself.
 */
function extractControlFlowBody(text: string): { kind: 'loop' | 'branch'; body: string } | null {
  const trimmed = text.trimStart();
  const leadMatch = /^(for|while|until|if)(?=\s|\(\()/i.exec(trimmed);
  if (!leadMatch) return null;

  const lead = leadMatch[1].toLowerCase();
  const kind: 'loop' | 'branch' = lead === 'if' ? 'branch' : 'loop';
  const bodyKeyword = kind === 'loop' ? 'do' : 'then';
  const endKeywords = kind === 'loop' ? new Set(['done']) : new Set(['fi', 'elif', 'else']);
  const nestOpeners = kind === 'loop' ? new Set(['for', 'while', 'until']) : new Set(['if']);
  const nestCloser = kind === 'loop' ? 'done' : 'fi';

  let quote: '"' | "'" | null = null;
  let parenDepth = 0;
  let atCmdStart = false;
  let bodyStart = -1;
  let bodyEnd = -1;
  let nesting = 0;

  let i = leadMatch[0].length;
  while (i < trimmed.length) {
    const ch = trimmed[i];
    if (quote) {
      if (ch === quote && trimmed[i - 1] !== '\\') quote = null;
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      atCmdStart = false;
      i += 1;
      continue;
    }
    if (ch === '(') {
      parenDepth += 1;
      atCmdStart = false;
      i += 1;
      continue;
    }
    if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
      i += 1;
      continue;
    }
    if (parenDepth > 0) {
      i += 1;
      continue;
    }
    if (ch === ';' || ch === '\n') {
      atCmdStart = true;
      i += 1;
      continue;
    }
    if ((ch === '&' || ch === '|') && trimmed[i + 1] === ch) {
      atCmdStart = true;
      i += 2;
      continue;
    }
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }

    // Read one unquoted word token.
    const wordStart = i;
    while (i < trimmed.length && !/[\s;|&()\n"']/.test(trimmed[i])) {
      i += 1;
    }
    if (i === wordStart) {
      // A character no branch above consumes: a single `|` or `&` (a pipe, a background job,
      // or a redirect such as `2>&1`) or an unmatched `)`. Step over it so the scan always advances.
      const isRedirect = ch === '&' && (trimmed[i - 1] === '>' || trimmed[i - 1] === '<' || trimmed[i + 1] === '>');
      if ((ch === '|' || ch === '&') && !isRedirect) atCmdStart = true;
      i += 1;
      continue;
    }
    const word = trimmed.slice(wordStart, i).toLowerCase();

    if (atCmdStart) {
      if (bodyStart === -1) {
        if (word === bodyKeyword) {
          bodyStart = i;
          // Skip separators/whitespace right after `do` or `then`.
          while (bodyStart < trimmed.length && /[\s;\n]/.test(trimmed[bodyStart])) {
            bodyStart += 1;
          }
          i = bodyStart;
          atCmdStart = true;
          continue;
        }
      } else {
        if (nestOpeners.has(word)) {
          nesting += 1;
        } else if (nesting === 0 && endKeywords.has(word)) {
          bodyEnd = wordStart;
          break;
        } else if (nesting > 0 && word === nestCloser) {
          nesting -= 1;
        }
      }
      atCmdStart = false;
    }
  }

  if (bodyStart === -1) return { kind, body: '' };
  let end = bodyEnd === -1 ? trimmed.length : bodyEnd;
  while (end > bodyStart && /[;\s]/.test(trimmed[end - 1])) end -= 1;
  return { kind, body: trimmed.slice(bodyStart, end).trim() };
}

function baseName(pathOrExe: string): string {
  const cleaned = trimEndSlashes(pathOrExe.replace(/^["']|["']$/g, ''), '/\\');
  const parts = cleaned.split(/[\\/]/);
  return parts[parts.length - 1] || cleaned;
}

function exeName(token: string): string {
  return baseName(token).toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, '');
}

function humanizeIdentifier(raw: string): string {
  const stem = baseName(raw)
    .replace(/\.[a-z0-9]{1,6}$/i, '')
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return stem;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

function isSetupSegment(tokens: string[]): boolean {
  const first = tokens[0] ? exeName(tokens[0]) : '';
  return (
    first === 'cd' ||
    first === 'pushd' ||
    first === 'popd' ||
    first === 'export' ||
    first === 'set' ||
    first === 'source' ||
    first === '.' ||
    first === 'mkdir' ||
    first === 'chcp'
  );
}

function findPort(tokens: string[], raw: string, allowShortP: boolean): string | null {
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    const longEq = /^--port=(\d{2,5})$/i.exec(tok);
    if (longEq) return longEq[1];
    if (/^--port$/i.test(tok) && /^\d{2,5}$/.test(tokens[i + 1] ?? '')) {
      return tokens[i + 1];
    }
    if (allowShortP) {
      const shortEq = /^-p=(\d{2,5})$/i.exec(tok);
      if (shortEq) return shortEq[1];
      if (tok === '-p' && /^\d{2,5}$/.test(tokens[i + 1] ?? '')) {
        return tokens[i + 1];
      }
    }
    const envPort = /^PORT=(\d{2,5})$/i.exec(tok);
    if (envPort) return envPort[1];
  }
  const urlPort = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[?::1\]?):(\d{2,5})\b/i.exec(raw);
  return urlPort ? urlPort[1] : null;
}

function withPort(label: string, port: string | null): string {
  return port ? `${label} (port ${port})` : label;
}

function firstPositionalAfter(tokens: string[], startIndex: number): string | null {
  for (let i = startIndex; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok === '--') return tokens[i + 1] ?? null;
    if (tok.startsWith('-')) {
      // Skip option value for common two-token flags.
      if (/^-(?:m|o|c|p|h|f|k|n|t|w|r|s|d|e|i|l|u|x|v)$/i.test(tok) || /^--[a-z0-9-]+$/i.test(tok)) {
        const next = tokens[i + 1];
        if (next && !next.startsWith('-') && !tok.includes('=')) {
          // Only skip if flag commonly takes a value.
          if (/^(?:-o|--output|--reporter|--repeat-each|--project|--config|--host|--port|--directory|-d|--cwd|-C|-m|--model|-s|--sandbox|-w|--workers)$/i.test(tok)) {
            i += 1;
          }
        }
      }
      continue;
    }
    return tok;
  }
  return null;
}

/** Clean short target word like a test suite name (`checkout`), ignoring paths and regexes. */
function cleanSimpleTarget(token: string | null): string | null {
  if (!token) return null;
  const trimmed = token.trim();
  if (!trimmed || trimmed.length > 28) return null;
  if (/[\\/|*?<>()\[\]{}$^~:]/.test(trimmed)) return null;
  if (/^\d+$/.test(trimmed)) return null;
  return trimmed;
}

function describeScriptPath(scriptToken: string, tokens: string[], raw: string): string {
  const file = baseName(scriptToken);
  const lowerFile = file.toLowerCase();
  const stem = humanizeIdentifier(file);
  const lowerStem = stem.toLowerCase();
  const lowerRaw = raw.toLowerCase();

  if (/(?:^|[_-])(?:serve|server|http_?server|web_?server|preview)(?:$|[_-])/i.test(lowerFile.replace(/\.[^.]+$/, ''))) {
    const port = findPort(tokens, raw, true);
    const isPreview = /preview|showcase|demo/.test(lowerRaw);
    return withPort(isPreview ? 'Local preview server' : 'Local server', port);
  }
  if (/^test[ _]|_test\b|\.test\.|\.spec\./i.test(lowerFile)) {
    return 'Running tests';
  }
  if (/bench(?:mark)?/i.test(scriptToken)) {
    const words = lowerStem.replace(/\bbench(?:mark)?\b/g, '').replace(/\s+/g, ' ').trim();
    return words ? `Running ${words} benchmark` : 'Running benchmark';
  }
  if (/^build\s+(.+)/i.test(lowerStem)) {
    return `Building ${lowerStem.replace(/^build\s+/i, '')}`;
  }
  if (/^(?:check|verify|audit)\s+(.+)/i.test(lowerStem)) {
    return `Checking ${lowerStem.replace(/^(?:check|verify|audit)\s+/i, '')}`;
  }
  if (/^sync\s+(.+)/i.test(lowerStem)) {
    return `Syncing ${lowerStem.replace(/^sync\s+/i, '')}`;
  }
  if (/^watch\s+(.+)/i.test(lowerStem)) {
    return `Watching ${lowerStem.replace(/^watch\s+/i, '')}`;
  }
  if (/^render\s+(.+)/i.test(lowerStem)) {
    return `Rendering ${lowerStem.replace(/^render\s+/i, '')}`;
  }
  if (stem && /[a-z]/i.test(stem)) {
    return clip(`Running ${lowerStem} script`, MAX_LABEL_CHARS);
  }
  return 'Running script';
}

function describePackageRunner(tokens: string[], raw: string): string {
  const runner = exeName(tokens[0]);
  let idx = 1;
  // Skip flags before the subcommand (e.g. `pnpm --dir app run dev`).
  while (idx < tokens.length && tokens[idx].startsWith('-')) {
    if (/^(?:--dir|--filter|-C|--prefix|--cwd)$/i.test(tokens[idx])) idx += 2;
    else idx += 1;
  }
  const sub = (tokens[idx] ?? '').toLowerCase();
  if (!sub) return `Running ${runner}`;

  if (sub === 'install' || sub === 'i' || sub === 'add' || sub === 'ci' || sub === 'update' || sub === 'up' || sub === 'upgrade') {
    return 'Installing packages';
  }
  if (sub === 'exec' || sub === 'dlx' || sub === 'x') {
    const rest = tokens.slice(idx + 1);
    if (rest.length > 0) return describeTokens(rest, raw);
    return `Running ${runner}`;
  }
  if (
    sub === 'vitest' ||
    sub === 'jest' ||
    sub === 'mocha' ||
    sub === 'playwright' ||
    sub === 'tsc' ||
    sub === 'svelte-check' ||
    sub === 'eslint' ||
    sub === 'prettier' ||
    sub === 'biome'
  ) {
    return describeTokens(tokens.slice(idx), raw);
  }

  const script = sub === 'run' ? (tokens[idx + 1] ?? '').toLowerCase() : sub;
  const restStart = sub === 'run' ? idx + 2 : idx + 1;
  const scriptArgs = tokens.slice(restStart);

  if (script === 'tauri') {
    const tauriSub = (scriptArgs[0] ?? '').toLowerCase();
    if (tauriSub === 'dev') return withPort('Desktop dev app', findPort(tokens, raw, true));
    if (tauriSub === 'build') return 'Building desktop app';
    return 'Running Tauri';
  }
  if (script === 'dev' || script === 'start' || script === 'serve') {
    return withPort('Dev server', findPort(tokens, raw, true));
  }
  if (script === 'preview') {
    return withPort('Preview server', findPort(tokens, raw, true));
  }
  if (script === 'test' || script.startsWith('test:')) {
    return 'Running tests';
  }
  if (script === 'build' || script.startsWith('build:')) {
    return 'Building project';
  }
  if (script === 'check' || script === 'typecheck' || script === 'type-check') {
    return 'Checking types';
  }
  if (script === 'lint' || script === 'format' || script === 'fmt') {
    return 'Checking code style';
  }
  if (script === 'watch') {
    return 'Watching project';
  }
  if (script) {
    const clean = humanizeIdentifier(script).toLowerCase();
    return clean ? clip(`Running ${clean}`, MAX_LABEL_CHARS) : `Running ${runner}`;
  }
  return `Running ${runner}`;
}

function describePython(tokens: string[], raw: string): string {
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok === '-m') {
      const mod = (tokens[idx + 1] ?? '').toLowerCase();
      const rest = tokens.slice(idx + 2);
      if (mod === 'http.server') {
        const posPort = rest.find((t) => /^\d{2,5}$/.test(t)) ?? null;
        return withPort('Local web server', findPort(tokens, raw, true) ?? posPort);
      }
      if (mod === 'pytest' || mod === 'unittest') return 'Running tests';
      if (mod === 'uvicorn' || mod === 'gunicorn' || mod === 'flask' || mod === 'fastapi') {
        return withPort('Web server', findPort(tokens, raw, true));
      }
      if (mod === 'pip') {
        const pipSub = (rest[0] ?? '').toLowerCase();
        if (pipSub === 'install' || pipSub === 'uninstall') return 'Installing packages';
      }
      if (mod === 'mypy' || mod === 'pyright') return 'Checking types';
      if (mod === 'ruff' || mod === 'black' || mod === 'flake8') return 'Checking code style';
      const cleanMod = humanizeIdentifier(mod.split('.').pop() || mod).toLowerCase();
      return cleanMod ? clip(`Running ${cleanMod}`, MAX_LABEL_CHARS) : 'Running Python';
    }
    if (tok === '-c') return 'Running Python snippet';
    if (tok.startsWith('-')) {
      idx += 1;
      continue;
    }
    return describeScriptPath(tok, tokens, raw);
  }
  return 'Running Python';
}

function describeSsh(tokens: string[], raw: string): string {
  const VALUE_FLAGS = new Set(['-b', '-c', '-D', '-E', '-e', '-F', '-I', '-i', '-J', '-L', '-l', '-m', '-O', '-o', '-p', '-Q', '-R', '-S', '-W', '-w']);
  let idx = 1;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (tok.startsWith('-')) {
      idx += VALUE_FLAGS.has(tok) ? 2 : 1;
      continue;
    }
    break;
  }
  const hostToken = tokens[idx];
  if (!hostToken) return 'Running remote command';
  const host = hostToken.includes('@') ? hostToken.slice(hostToken.indexOf('@') + 1) : hostToken;
  const remoteTokens = tokens.slice(idx + 1);
  if (remoteTokens.length === 0) return clip(`Connecting to ${host}`, MAX_LABEL_CHARS);
  const remoteRaw = remoteTokens.join(' ');
  const remoteDesc = describeCommandBody(remoteRaw);
  if (remoteDesc && remoteDesc !== 'Running command') {
    return clip(`${remoteDesc} on ${host}`, MAX_LABEL_CHARS);
  }
  return clip(`Running command on ${host}`, MAX_LABEL_CHARS);
}

function describeTokens(rawTokens: string[], raw: string): string {
  const tokens = [...rawTokens];
  // Strip leading env assignments (`FOO=bar`) and thin command wrappers.
  let guard = 0;
  while (tokens.length > 0 && guard < 8) {
    guard += 1;
    if (isEnvAssignment(tokens[0])) {
      tokens.shift();
      continue;
    }
    const head = exeName(tokens[0]);
    if (head === 'env' || head === 'nohup' || head === 'sudo' || head === 'time' || head === 'exec') {
      tokens.shift();
      while (tokens[0]?.startsWith('-')) tokens.shift();
      continue;
    }
    if (head === 'timeout') {
      tokens.shift();
      while (tokens[0]?.startsWith('-')) tokens.shift();
      if (tokens[0] && /^\d+[smhd]?$/.test(tokens[0])) tokens.shift();
      continue;
    }
    if (head === 'npx' || head === 'bunx') {
      tokens.shift();
      while (tokens[0]?.startsWith('-')) tokens.shift();
      continue;
    }
    if (head === 'uv') {
      const sub = (tokens[1] ?? '').toLowerCase();
      if (sub === 'run') {
        tokens.splice(0, 2);
        while (tokens[0]?.startsWith('-')) {
          if (/^(?:--python|--with|--directory|-p)$/i.test(tokens[0])) tokens.splice(0, 2);
          else tokens.shift();
        }
        continue;
      }
      if (sub === 'sync' || sub === 'pip' || sub === 'add') return 'Installing packages';
    }
    if ((head === 'bash' || head === 'sh' || head === 'zsh') && (tokens[1] === '-c' || tokens[1] === '-lc') && tokens[2]) {
      return describeCommand(tokens[2]);
    }
    if (head === 'cmd' && /^\/[ck]$/i.test(tokens[1] ?? '') && tokens[2]) {
      return describeCommand(tokens.slice(2).join(' '));
    }
    if (head === 'powershell' || head === 'pwsh') {
      const cmdIdx = tokens.findIndex((t) => /^-c(?:ommand)?$/i.test(t));
      if (cmdIdx >= 0 && tokens[cmdIdx + 1]) {
        const inner = tokens.slice(cmdIdx + 1).join(' ');
        if (/get-ciminstance\s+win32_process|get-process/i.test(inner)) return 'Checking running processes';
        if (/invoke-webrequest|invoke-restmethod/i.test(inner)) return 'Fetching URL';
        if (/\.ps1\b/i.test(inner)) {
          const ps1 = tokens.slice(cmdIdx + 1).find((t) => /\.ps1$/i.test(t));
          if (ps1) return describeScriptPath(ps1, tokens, inner);
        }
        return 'Running PowerShell command';
      }
      const ps1 = tokens.slice(1).find((t) => /\.ps1$/i.test(t));
      if (ps1) return describeScriptPath(ps1, tokens, raw);
      return 'Running PowerShell command';
    }
    break;
  }

  if (tokens.length === 0) return 'Running command';
  const head = exeName(tokens[0]);
  const sub = (tokens[1] ?? '').toLowerCase();

  // Package managers & script runners
  if (head === 'pnpm' || head === 'npm' || head === 'yarn' || head === 'bun') {
    if (head === 'bun' && tokens[1] && /\.(?:[cm]?[jt]sx?)$/i.test(tokens[1])) {
      return describeScriptPath(tokens[1], tokens, raw);
    }
    return describePackageRunner(tokens, raw);
  }

  // Python
  if (head === 'python' || head === 'python3' || head === 'py' || /^python3\.\d+$/.test(head)) {
    return describePython(tokens, raw);
  }

  // Node / TS / Deno
  if (head === 'node' || head === 'tsx' || head === 'ts-node' || head === 'deno') {
    if (tokens.includes('-e') || tokens.includes('--eval')) return 'Running JavaScript snippet';
    const script = tokens.slice(1).find((t) => !t.startsWith('-'));
    if (script) return describeScriptPath(script, tokens, raw);
    return 'Running Node script';
  }

  // Dev & web servers
  if (head === 'vite' || head === 'next' || head === 'nuxt' || head === 'astro' || head === 'hugo') {
    if (sub === 'build') return 'Building project';
    if (sub === 'preview') return withPort('Preview server', findPort(tokens, raw, true));
    return withPort('Dev server', findPort(tokens, raw, true));
  }
  if (head === 'uvicorn' || head === 'gunicorn' || head === 'flask' || head === 'fastapi' || head === 'caddy' || head === 'nginx') {
    return withPort('Web server', findPort(tokens, raw, true));
  }

  // Tests
  if (head === 'playwright') {
    if (sub === 'test') {
      const target = cleanSimpleTarget(firstPositionalAfter(tokens, 2));
      return target ? `Running browser tests (${target})` : 'Running browser tests';
    }
    return 'Running Playwright';
  }
  if (head === 'pytest' || head === 'vitest' || head === 'jest' || head === 'mocha') {
    return 'Running tests';
  }

  // Typecheck & lint & build
  if (head === 'tsc' || head === 'svelte-check' || head === 'mypy' || head === 'pyright') {
    return 'Checking types';
  }
  if (head === 'eslint' || head === 'ruff' || head === 'prettier' || head === 'biome') {
    return 'Checking code style';
  }
  if (head === 'cargo') {
    if (sub === 'test') return 'Running tests';
    if (sub === 'build') return 'Building project';
    if (sub === 'check') return 'Checking types';
    if (sub === 'clippy') return 'Checking code style';
    if (sub === 'run') return 'Running Rust app';
    if (sub === 'fetch' || sub === 'install') return 'Installing packages';
    return 'Running Cargo';
  }
  if (head === 'go') {
    if (sub === 'test') return 'Running tests';
    if (sub === 'build') return 'Building project';
    if (sub === 'run') return 'Running Go app';
    return 'Running Go';
  }
  if (head === 'make' || head === 'cmake' || head === 'webpack' || head === 'esbuild' || head === 'rollup') {
    return 'Building project';
  }
  if (head === 'pip' || head === 'pip3' || head === 'brew' || head === 'winget' || head === 'apt' || head === 'apt-get') {
    if (sub === 'install' || sub === 'upgrade' || sub === 'update') return 'Installing packages';
  }

  // AI & agent CLIs
  if (head === 'codex') return 'Running Codex task';
  if (head === 'claude') return 'Running Claude Code task';
  if (head === 'hermes') {
    if (sub === 'peer' && (tokens[2] ?? '').toLowerCase() === 'dm' && tokens[3]) {
      return clip(`Messaging ${tokens[3]}`, MAX_LABEL_CHARS);
    }
    return 'Running Hermes command';
  }

  // Git & GitHub CLI
  if (head === 'git') {
    if (sub === 'status') return 'Checking repository status';
    if (sub === 'diff') return 'Checking code changes';
    if (sub === 'log' || sub === 'show') return 'Reading git history';
    if (sub === 'push') return 'Pushing changes';
    if (sub === 'pull' || sub === 'fetch') return 'Updating repository';
    if (sub === 'commit') return 'Committing changes';
    if (sub === 'checkout' || sub === 'switch') return 'Switching branch';
    if (sub === 'clone') return 'Cloning repository';
    return 'Running git command';
  }
  if (head === 'gh') {
    if (sub === 'pr') {
      const action = (tokens[2] ?? '').toLowerCase();
      if (action === 'create') return 'Creating pull request';
      if (action === 'merge') return 'Merging pull request';
      return 'Checking pull request';
    }
    if (sub === 'run') return 'Checking CI status';
    if (sub === 'issue') return 'Checking GitHub issues';
    return 'Using GitHub CLI';
  }

  // Remote & network
  if (head === 'ssh') return describeSsh(tokens, raw);
  if (head === 'scp') return 'Copying files';
  if (head === 'rsync') return 'Syncing files';
  if (head === 'curl' || head === 'wget') {
    const urlMatch = /https?:\/\/([^\s/'"`]+)/i.exec(raw);
    if (urlMatch) return clip(`Fetching ${urlMatch[1]}`, MAX_LABEL_CHARS);
    return 'Fetching URL';
  }

  // Media, containers, waits, logs
  if (head === 'ffmpeg') return 'Processing media';
  if (head === 'blender') return 'Rendering in Blender';
  if (head === 'whisper') return 'Transcribing audio';
  if (head === 'docker' || head === 'podman') {
    if (sub === 'build') return 'Building container';
    if (sub === 'compose' || sub === 'run' || sub === 'start') return 'Running container';
    return 'Managing containers';
  }
  if (head === 'sleep' || head === 'start-sleep') return 'Waiting';
  if (head === 'watch') return 'Watching output';
  if (head === 'tail') return tokens.some((t) => /^-.*f/.test(t)) ? 'Watching logs' : 'Reading a file';

  // Basic file/search utilities
  if (head === 'ls' || head === 'dir' || head === 'tree') return 'Listing files';
  if (head === 'cat' || head === 'head' || head === 'less' || head === 'more' || head === 'type') return 'Reading a file';
  if (head === 'rg' || head === 'grep' || head === 'find' || head === 'fd') return 'Searching files';
  if (head === 'rm' || head === 'mv' || head === 'cp' || head === 'mkdir') return 'Managing files';

  // Shell script file executed directly (e.g. `./scripts/deploy.sh`)
  if (/\.(?:sh|bash|zsh|py|js|ts|ps1)$/i.test(tokens[0])) {
    return describeScriptPath(tokens[0], tokens, raw);
  }

  // Never fall through to "Running for" / "Running while" / "Running if" on shell keywords.
  if (SHELL_LOOP_KEYWORDS.has(head)) return 'Running shell loop';
  if (SHELL_CONTROL_KEYWORDS.has(head)) return 'Running command';

  // Fallback: clean program name without flags or raw paths.
  if (/^[a-z][a-z0-9._-]{1,28}$/i.test(head)) {
    return `Running ${head}`;
  }
  return 'Running command';
}

function describeSegment(segment: string): string {
  const trimmed = segment.trim();
  if (!trimmed) return 'Running command';
  // Take the first stage of a pipeline so `cmd | head` describes `cmd`, not `head`.
  const firstStage = trimmed.split(/\s*\|\s*/)[0] ?? trimmed;
  const tokens = tokenizeShell(firstStage);
  if (tokens.length === 0) return 'Running command';
  return describeTokens(tokens, trimmed);
}

function describeCommandBody(text: string, depth = 0): string {
  if (depth > 6) return 'Running command';
  const remaining = stripLeadingSetup(text);
  if (!remaining) return 'Running command';

  const controlFlow = extractControlFlowBody(remaining);
  if (controlFlow) {
    if (controlFlow.body) {
      const inner = describeCommandBody(controlFlow.body, depth + 1);
      if (inner !== 'Running command') return inner;
    }
    return controlFlow.kind === 'loop' ? 'Running shell loop' : 'Running command';
  }

  const firstLine = firstNonEmptyLine(remaining);
  const segments = splitShellSegments(firstLine);
  const mainSegment =
    segments.find((segment) => {
      const tokens = tokenizeShell(segment);
      return tokens.length > 0 && !isSetupSegment(tokens);
    }) ??
    segments[0] ??
    firstLine;

  return describeSegment(mainSegment);
}

/**
 * Turns a raw shell command into a short plain-language description.
 * Honors an explicit leading `# ...` comment when followed by a command.
 */
export function describeCommand(command: string | null | undefined): string {
  if (!command || !command.trim()) return 'Running command';
  const commented = extractCommentLabel(command, { requireBody: true });
  if (commented) return commented;

  const nonCommentLines = command
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
  const joined = nonCommentLines.length > 0 ? nonCommentLines.join('\n') : firstNonEmptyLine(command);

  return describeCommandBody(joined);
}

function isRawCommandLabel(label: string, command: string): boolean {
  const normLabel = label.replace(/\s+/g, ' ').trim();
  const normFirst = firstNonEmptyLine(command);
  if (!normLabel) return true;
  if (!normFirst) return false;
  if (normLabel === normFirst) return true;
  // The bridge clips long first lines with a trailing ellipsis.
  if (normLabel.endsWith('…')) {
    const prefix = normLabel.slice(0, -1).trim();
    if (prefix.length >= 12 && normFirst.startsWith(prefix)) return true;
  }
  return false;
}

/**
 * The plain-language title shown for a background task.
 *
 * Priority:
 * 1. Explicit first-line `# ...` comment in the command.
 * 2. Explicit human `label` supplied by the gateway (different from the raw command line).
 * 3. Automatic plain-language translation of the command.
 */
export function describeBackgroundTask(task: Pick<BackgroundTask, 'command' | 'label'>): string {
  const commented = extractCommentLabel(task.command, { requireBody: true });
  if (commented) return commented;

  const rawLabel = (task.label ?? '').replace(/\s+/g, ' ').trim();
  if (rawLabel && !rawLabel.startsWith('#') && !isRawCommandLabel(rawLabel, task.command ?? '')) {
    return clip(rawLabel, MAX_LABEL_CHARS);
  }

  return describeCommand(task.command || rawLabel);
}

function extractFileName(preview: string | null | undefined): string | null {
  if (!preview) return null;
  const flat = preview.replace(/\s+/g, ' ').trim();
  if (!flat) return null;
  // Strip surrounding quotes or line ranges like `foo.ts:10-40`.
  const firstToken = flat.split(/\s+/)[0]?.replace(/^["']|["']$/g, '').replace(/:\d+(?:-\d+)?$/, '') ?? '';
  if (!firstToken) return null;
  const name = baseName(firstToken);
  if (!name || name === '.' || name === '..' || name.length > 48) return null;
  // Avoid treating prose or JSON blobs as filenames.
  if (/[{}[\]<>|*?"']/.test(name)) return null;
  return name;
}

function extractHostname(preview: string | null | undefined): string | null {
  if (!preview) return null;
  const match = /https?:\/\/([^\s/'"`<>]+)/i.exec(preview);
  return match ? match[1] : null;
}

function describeMcpOrConnectorTool(tool: string): string {
  const lower = tool.toLowerCase();
  if (lower.includes('remote_browser')) return 'Using remote browser';
  if (lower.includes('remote_computer')) return 'Using remote desktop';

  const parts = tool.split('__').filter(Boolean);
  // `mcp__<server>__<action>` or `connectors__<app>__<action>`
  const service = parts.length >= 2 ? parts[1] : parts[0];
  const niceService = humanizeIdentifier(service);
  if (niceService) {
    const titled = niceService.charAt(0).toUpperCase() + niceService.slice(1);
    return `Using ${titled}`;
  }
  return 'Using connected tool';
}

/**
 * Turns a sub-agent's active tool call and raw argument preview into a short plain-language
 * activity phrase (for pills, working-pane rows, and live status headers).
 */
export function describeToolAction(tool: string, preview?: string | null): string {
  const name = tool.trim();
  const lower = name.toLowerCase();
  const rawPreview = preview ?? '';

  if (lower === 'read_file' || lower === 'view_file') {
    const file = extractFileName(rawPreview);
    return file ? `Reading ${file}` : 'Reading a file';
  }
  if (lower === 'write_file' || lower === 'create_file') {
    const file = extractFileName(rawPreview);
    return file ? `Writing ${file}` : 'Writing a file';
  }
  if (lower === 'patch' || lower === 'edit_file' || lower === 'apply_patch') {
    const file = extractFileName(rawPreview);
    return file ? `Editing ${file}` : 'Editing a file';
  }
  if (lower === 'search_files' || lower === 'grep' || lower === 'glob' || lower === 'find_files') {
    const flat = rawPreview.replace(/\s+/g, ' ').trim();
    if (flat && flat.length <= 28 && !/[\\/|*?<>()\[\]{}$^~:]/.test(flat) && !flat.includes('__')) {
      return `Searching for ${flat}`;
    }
    return 'Searching files';
  }
  if (lower === 'terminal' || lower === 'run_command' || lower === 'bash' || lower === 'shell') {
    return rawPreview.trim() ? describeCommand(rawPreview) : 'Running a command';
  }
  if (lower === 'execute_code') {
    return extractCommentLabel(rawPreview) ?? 'Running a script';
  }
  if (lower === 'web_search' || lower === 'search') {
    const query = rawPreview.replace(/\s+/g, ' ').trim();
    return query ? `Searching the web: ${clip(query, MAX_QUERY_CHARS)}` : 'Searching the web';
  }
  if (lower === 'web_extract' || lower === 'read_url' || lower === 'fetch_url') {
    const host = extractHostname(rawPreview);
    return host ? `Reading ${host}` : 'Reading a web page';
  }
  if (lower === 'browser_exec' || lower.startsWith('browser_')) {
    return extractCommentLabel(rawPreview) ?? 'Using the browser';
  }
  if (lower === 'vision_analyze') return 'Inspecting an image';
  if (lower === 'image_generate') return 'Generating an image';
  if (lower === 'delegate_task') return 'Starting a sub-agent';
  if (lower === 'memory') return 'Updating memory';
  if (lower === 'session_search') return 'Searching past chats';
  if (lower === 'skill_view' || lower === 'skills_list') return 'Reading a skill';
  if (lower === 'skill_manage') return 'Updating a skill';
  if (lower === 'clarify') return 'Waiting for your answer';
  if (lower === 'todo_list') return 'Updating checklist';
  if (lower === 'process_manage') return 'Checking a background task';
  if (lower === 'computer_use') return 'Using the desktop';

  if (lower.startsWith('mcp__') || lower.startsWith('connectors__')) {
    return describeMcpOrConnectorTool(name);
  }

  const words = humanizeIdentifier(name).toLowerCase();
  return words ? `Using ${words}` : 'Working…';
}

interface ParsedProcessEntry {
  command: string;
  failed: boolean;
}

/**
 * Extracts each finished background command from a Hermes `process_complete` gateway notice
 * (single or batched).
 */
function parseProcessNoticeEntries(text: string): ParsedProcessEntry[] {
  const entries: ParsedProcessEntry[] = [];
  const lines = text.split(/\r?\n/);
  let lastFailed = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const header = /\[IMPORTANT:\s*Background process\s+\S+\s+([^\]]+)/i.exec(line);
    if (header) {
      const statusText = header[1].toLowerCase();
      const exitMatch = /exit code\s+(-?\d+)/i.exec(statusText);
      lastFailed =
        statusText.includes('failed') ||
        (exitMatch !== null && Number.parseInt(exitMatch[1], 10) !== 0);
      continue;
    }
    const cmdMatch = /^Command:\s*(.+)$/i.exec(line);
    if (cmdMatch) {
      let cmd = cmdMatch[1].trim();
      // Preserve a second line if the command opened with a `# label` comment.
      if (cmd.startsWith('#') && i + 1 < lines.length && !/^Output:/i.test(lines[i + 1])) {
        const next = lines[i + 1].trim();
        if (next) cmd = `${cmd}\n${next}`;
      }
      entries.push({ command: cmd, failed: lastFailed });
      lastFailed = false;
    }
  }
  return entries;
}

function collapseDuplicateLabels(labels: string[]): string[] {
  const counts = new Map<string, number>();
  const order: string[] = [];
  for (const label of labels) {
    const count = counts.get(label) ?? 0;
    if (count === 0) order.push(label);
    counts.set(label, count + 1);
  }
  return order.map((label) => {
    const count = counts.get(label) ?? 1;
    return count > 1 ? `${label} (×${count})` : label;
  });
}

/**
 * Formats a `process_complete` gateway notice into plain English naming the specific tasks
 * that finished, so it is clear which jobs ended versus any servers still running.
 * Returns null when the notice carries no recognizable command.
 */
export function describeProcessCompleteNotice(
  text: string,
  title?: string | null,
): string | null {
  const entries = parseProcessNoticeEntries(text);
  if (entries.length === 1) {
    const verb = entries[0].failed ? 'Background task failed' : 'Background task finished';
    return clip(`${verb}: ${describeCommand(entries[0].command)}`, MAX_NOTICE_CHARS);
  }
  if (entries.length > 1) {
    const labels = collapseDuplicateLabels(entries.map((entry) => describeCommand(entry.command)));
    const shown = labels.slice(0, 3);
    const extra = labels.length - shown.length;
    const summary = extra > 0 ? `${shown.join(', ')}, +${extra} more` : shown.join(', ');
    return clip(`${entries.length} background tasks finished: ${summary}`, MAX_NOTICE_CHARS);
  }

  if (title) {
    const singleTitle = /^Background Process (Finished|Failed|Completed):\s*(.+)$/i.exec(title.trim());
    if (singleTitle) {
      const verb = singleTitle[1].toLowerCase() === 'failed'
        ? 'Background task failed'
        : 'Background task finished';
      return clip(`${verb}: ${describeCommand(singleTitle[2])}`, MAX_NOTICE_CHARS);
    }
  }

  return null;
}

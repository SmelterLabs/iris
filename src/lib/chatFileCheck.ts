/**
 * Verifies candidate file pills in chat replies against the session's working folder, and picks
 * the best match when a file is named without its folder.
 *
 * Unverified or missing pills stay plain neutral code pills (no purple accent, no icon, no click
 * or keyboard target). Requests from all replies rendered in the same turn are batched into one
 * backend call per `(agentId, root)` and cached briefly in a bounded LRU map.
 */
import { artifactIdentityPath, isBareFileName } from './artifacts';
import { checkWorkspaceFiles, type CheckedFileResult } from './attachmentsIpc';

export type FileChecker = (
  agentId: string,
  root: string | null,
  paths: string[],
) => Promise<CheckedFileResult[]>;

const MAX_CACHE_ENTRIES = 500;
const MAX_BATCH_PATHS = 100;
const FOUND_TTL_MS = 15_000;
const MISSING_TTL_MS = 5_000;

interface CacheEntry {
  result: CheckedFileResult;
  expiresAt: number;
}

const cache = new Map<string, CacheEntry>();
const inFlight = new Map<string, Promise<CheckedFileResult>>();

interface PendingBatch {
  agentId: string;
  root: string | null;
  checker: FileChecker;
  items: Map<string, Array<(res: CheckedFileResult) => void>>;
}

const pendingBatches = new Map<string, PendingBatch>();
const batchKeysByChecker = new WeakMap<FileChecker, number>();
let nextCheckerId = 1;

function checkerId(checker: FileChecker): number {
  let id = batchKeysByChecker.get(checker);
  if (!id) {
    id = nextCheckerId++;
    batchKeysByChecker.set(checker, id);
  }
  return id;
}

function cacheKey(agentId: string, root: string | null, path: string): string {
  return `${agentId}\0${root ?? ''}\0${path}`;
}

export function getCachedFileCheck(
  agentId: string,
  root: string | null,
  path: string,
  now = Date.now(),
): CheckedFileResult | null {
  const key = cacheKey(agentId, root, path);
  const entry = cache.get(key);
  if (!entry) return null;
  if (entry.expiresAt <= now) {
    cache.delete(key);
    return null;
  }
  // Refresh recency.
  cache.delete(key);
  cache.set(key, entry);
  return entry.result;
}

function putCachedFileCheck(
  agentId: string,
  root: string | null,
  path: string,
  result: CheckedFileResult,
  now = Date.now(),
): void {
  if (result.status === 'unknown') return;
  const ttl = result.status === 'missing' ? MISSING_TTL_MS : FOUND_TTL_MS;
  const key = cacheKey(agentId, root, path);
  cache.delete(key);
  cache.set(key, { result, expiresAt: now + ttl });
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** Drop cached `missing` verdicts for one workspace (e.g. after a turn that may have written files). */
export function clearMissingFileChecks(agentId: string, root: string | null): void {
  const prefix = `${agentId}\0${root ?? ''}\0`;
  for (const [key, entry] of cache) {
    if (key.startsWith(prefix) && entry.result.status === 'missing') {
      cache.delete(key);
    }
  }
}

/** Clear all cached verification verdicts. Intended for tests. */
export function clearChatFileCheckCache(): void {
  cache.clear();
  inFlight.clear();
}

async function flushBatch(batchKey: string): Promise<void> {
  const batch = pendingBatches.get(batchKey);
  if (!batch) return;
  pendingBatches.delete(batchKey);
  const paths = [...batch.items.keys()];
  const useCache = batch.checker === checkWorkspaceFiles;
  const results: CheckedFileResult[] = [];
  for (let start = 0; start < paths.length; start += MAX_BATCH_PATHS) {
    const slice = paths.slice(start, start + MAX_BATCH_PATHS);
    let chunk: CheckedFileResult[];
    try {
      const raw = await batch.checker(batch.agentId, batch.root, slice);
      chunk =
        Array.isArray(raw) && raw.length === slice.length
          ? raw
          : slice.map(() => ({ status: 'unknown' }));
    } catch {
      chunk = slice.map(() => ({ status: 'unknown' }));
    }
    results.push(...chunk);
  }
  const now = Date.now();
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i];
    const res = results[i] ?? { status: 'unknown' };
    if (useCache) {
      putCachedFileCheck(batch.agentId, batch.root, path, res, now);
    }
    const resolvers = batch.items.get(path) ?? [];
    for (const resolve of resolvers) resolve(res);
  }
}

/**
 * Check one candidate path via the shared microtask batcher. Identical concurrent lookups share
 * one in-flight request.
 */
export function checkChatFile(
  agentId: string,
  root: string | null,
  path: string,
  checker: FileChecker = checkWorkspaceFiles,
): Promise<CheckedFileResult> {
  const useCache = checker === checkWorkspaceFiles;
  if (useCache) {
    const cached = getCachedFileCheck(agentId, root, path);
    if (cached) return Promise.resolve(cached);
  }
  const key = `${checkerId(checker)}\0${cacheKey(agentId, root, path)}`;
  const existing = inFlight.get(key);
  if (existing) return existing;

  const promise = new Promise<CheckedFileResult>((resolve) => {
    const batchKey = `${checkerId(checker)}\0${agentId}\0${root ?? ''}`;
    let batch = pendingBatches.get(batchKey);
    if (!batch) {
      batch = { agentId, root, checker, items: new Map() };
      pendingBatches.set(batchKey, batch);
      queueMicrotask(() => {
        void flushBatch(batchKey);
      });
    }
    const waiters = batch.items.get(path);
    if (waiters) {
      waiters.push(resolve);
    } else {
      batch.items.set(path, [resolve]);
    }
  }).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, promise);
  return promise;
}

// --- DOM pill promotion / demotion -------------------------------------------------------

interface PillOrigin {
  encodedPath: string;
  path: string;
  icon: string | null;
  title: string;
  byName: boolean;
  button: HTMLButtonElement | null;
  buttonAriaLabel: string;
}

const pillOrigins = new WeakMap<HTMLElement, PillOrigin>();

export function readPillOrigin(el: HTMLElement): PillOrigin | null {
  const saved = pillOrigins.get(el);
  if (saved) return saved;
  const encodedPath = el.dataset.artifactPath;
  if (!encodedPath) return null;
  let path: string;
  try {
    path = decodeURIComponent(encodedPath);
  } catch {
    return null;
  }
  const button = el.querySelector<HTMLButtonElement>(':scope > button');
  const origin: PillOrigin = {
    encodedPath,
    path,
    icon: el.dataset.fileIcon ?? null,
    title: el.getAttribute('title') ?? `Open ${path} in Artifacts`,
    byName: el.dataset.byName !== undefined,
    button,
    buttonAriaLabel: button?.getAttribute('aria-label') ?? `Open ${path} in Artifacts`,
  };
  pillOrigins.set(el, origin);
  return origin;
}

/** Turn a candidate pill into a neutral non-clickable code pill (or plain text for links). */
export function demoteFilePill(el: HTMLElement, state: 'pending' | 'missing'): void {
  const origin = readPillOrigin(el);
  if (!origin) return;
  el.dataset.artifactCandidate = origin.encodedPath;
  el.dataset.artifactState = state;
  el.classList.remove('iris-artifact-link');
  delete el.dataset.artifactPath;
  delete el.dataset.fileIcon;
  delete el.dataset.byName;
  el.removeAttribute('title');
  if (origin.button && origin.button.parentElement === el) {
    origin.button.remove();
  }
}

/** Restore a candidate pill as an interactive purple file pill (optionally pointing at a resolved path). */
export function promoteFilePill(el: HTMLElement, resolvedPath?: string): void {
  const origin = readPillOrigin(el);
  if (!origin) return;
  const targetPath = resolvedPath ?? origin.path;
  const title = `Open ${targetPath} in Artifacts`;
  delete el.dataset.artifactCandidate;
  delete el.dataset.artifactState;
  el.classList.add('iris-artifact-link');
  el.dataset.artifactPath = encodeURIComponent(targetPath);
  if (origin.icon) el.dataset.fileIcon = origin.icon;
  // Once a bare file name resolves to a concrete path in the folder, it is no longer by-name.
  if (resolvedPath && !isBareFileName(resolvedPath)) {
    delete el.dataset.byName;
  } else if (origin.byName) {
    el.dataset.byName = '';
  } else {
    delete el.dataset.byName;
  }
  el.setAttribute('title', title);
  if (origin.button) {
    origin.button.setAttribute('aria-label', title);
    if (origin.button.parentElement !== el) {
      el.prepend(origin.button);
    }
  }
}

// --- Bare file name depth selection ------------------------------------------------------

const SECRET_FOLDERS = new Set(['.ssh', '.aws', '.gnupg', '.kube', '.docker']);
const SECRET_NAMES = new Set([
  'id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519', '.netrc', '_netrc', '.npmrc', '.pypirc',
  '.git-credentials', '.pgpass', '.my.cnf', '.vault-token', '.anthropic_oauth.json',
  '.copilot_jwt.json',
]);
const SECRET_STARTS = ['.env', '.op.env', '.claude.json', 'web-devices.json', 'web-pairing-code.json', 'hermes-backup-'];
const SECRET_EXTS = new Set(['pem', 'key', 'pfx', 'p12', 'kdbx', 'keystore', 'jks']);
const SIGN_IN_PLACES = [
  '.azure/accesstokens.json', '.azure/msal_token_cache.bin', '.azure/msal_token_cache.json',
  '.azure/service_principal_entries.bin', '.azure/service_principal_entries.json',
  '.cargo/credentials', '.cargo/credentials.toml', '.claude/.credentials.json',
  '.codex/auth.json', '.config/containers/auth.json', '.config/gcloud', '.config/gh/hosts.yml',
  '.config/git/credentials', '.config/rclone/rclone.conf', '.gemini/oauth_creds.json',
  '.local/share/opencode/auth.json', '.local/state/hermes', '.qwen/oauth_creds.json',
  'appdata/roaming/gcloud', 'appdata/roaming/github cli/hosts.yml', 'appdata/roaming/rclone/rclone.conf',
];

/** Client-side mirror of `names_secret` so `findByName` skips secret paths when searching hidden folders. */
export function namesSecretPath(relPath: string): boolean {
  const parts = relPath.replace(/\\/g, '/').toLowerCase().split('/').filter(Boolean);
  if (parts.length === 0) return false;
  const name = parts[parts.length - 1];
  const whole = `/${parts.join('/')}/`;
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  return (
    parts.some((p) => SECRET_FOLDERS.has(p)) ||
    SECRET_NAMES.has(name) ||
    SECRET_STARTS.some((start) => name.startsWith(start)) ||
    SECRET_EXTS.has(ext) ||
    SIGN_IN_PLACES.some((place) => whole.includes(`/${place}/`))
  );
}

export type ByNameChoice =
  | { kind: 'none' }
  | { kind: 'single'; path: string }
  | { kind: 'multiple'; paths: string[] };

/**
 * Choose among candidate relative paths matching a bare file name under `root`.
 * Opens the single shallowest match directly; asks only when multiple paths tie at the shallowest
 * depth. When `base` is a subfolder inside `root` (e.g. a link inside a Markdown file), a match
 * sitting directly inside `base` counts at depth 0 alongside `root`.
 */
export function chooseByNameMatch(
  paths: string[],
  root: string,
  targetName: string,
  base: string | null,
): ByNameChoice {
  const filtered = [...new Set(paths)].filter((p) => !namesSecretPath(p));
  if (filtered.length === 0) return { kind: 'none' };
  const baseIdentity =
    base && base !== root ? artifactIdentityPath(targetName, base) : null;
  const depthOf = (p: string): number => {
    if (baseIdentity && artifactIdentityPath(p, root) === baseIdentity) return 0;
    return p.split('/').length - 1;
  };
  filtered.sort((a, b) => {
    const diff = depthOf(a) - depthOf(b);
    if (diff !== 0) return diff;
    const rawDiff = a.split('/').length - b.split('/').length;
    if (rawDiff !== 0) return rawDiff;
    return a.toLowerCase().localeCompare(b.toLowerCase()) || a.localeCompare(b);
  });
  const minDepth = depthOf(filtered[0]);
  const tied = filtered.filter((p) => depthOf(p) === minDepth);
  if (tied.length === 1) return { kind: 'single', path: tied[0] };
  return { kind: 'multiple', paths: filtered };
}

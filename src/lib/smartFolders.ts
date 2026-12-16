import { sessionKeyOf } from './pendingSessions';
import { compareSessions } from './sessions';
import type { OrderByDial, OrderDirection, SessionSummary, SmartFolderRule } from './types';

/** Validate an editor draft before saving. Preserve the id and any newer preference fields. */
export function normalizeSmartFolder(rule: SmartFolderRule): SmartFolderRule | null {
  const id = rule.id.trim();
  const name = rule.name.trim();
  const titlePrefix = rule.titlePrefix.trim();
  return id && name && titlePrefix ? { ...rule, id, name, titlePrefix } : null;
}

interface CompiledSmartFolder {
  id: string;
  /** Trimmed, lowercased title prefix. */
  prefix: string;
  /** `alsoShowInRegular` is off: matching sessions leave the regular list. */
  separate: boolean;
}

/** Valid rules in order, first of each id only, ready for matching. */
function compileSmartFolders(rules: readonly SmartFolderRule[]): CompiledSmartFolder[] {
  const ids = new Set<string>();
  const folders: CompiledSmartFolder[] = [];
  for (const rule of rules) {
    const folder = normalizeSmartFolder(rule);
    if (!folder || ids.has(folder.id)) continue;
    ids.add(folder.id);
    folders.push({
      id: folder.id,
      prefix: folder.titlePrefix.toLowerCase(),
      separate: !folder.alsoShowInRegular,
    });
  }
  return folders;
}

/** The folders a session is listed in. Pinned sessions stay in Pinned and match none. */
function matchingFolders(
  session: Pick<SessionSummary, 'title' | 'pinned'>,
  folders: readonly CompiledSmartFolder[],
): CompiledSmartFolder[] {
  if (session.pinned) return [];
  const title = session.title.trim().toLowerCase();
  return folders.filter((folder) => title.startsWith(folder.prefix));
}

/**
 * Build a test for whether a session is taken out of the regular list by a Smart Folder:
 * it is unpinned and matches at least one folder with `alsoShowInRegular` off.
 */
export function smartFolderSeparator(
  rules: readonly SmartFolderRule[],
): (session: Pick<SessionSummary, 'title' | 'pinned'>) => boolean {
  const folders = compileSmartFolders(rules).filter((folder) => folder.separate);
  if (!folders.length) return () => false;
  return (session) => matchingFolders(session, folders).length > 0;
}

/** Whether a Smart Folder takes this session out of the regular list. */
export function isSeparatedIntoSmartFolder(
  session: Pick<SessionSummary, 'title' | 'pinned'>,
  rules: readonly SmartFolderRule[],
): boolean {
  return smartFolderSeparator(rules)(session);
}

/** Pass filterSessions' eligible rows. Search includes every identity once, even across views. */
export function deriveSmartFolders(
  eligible: readonly SessionSummary[],
  rules: readonly SmartFolderRule[],
  { orderBy, direction }: { orderBy: OrderByDial; direction: OrderDirection },
) {
  const folders = compileSmartFolders(rules);
  const byFolderId = new Map<string, SessionSummary[]>(folders.map((f) => [f.id, []]));

  const seen = new Set<string>();
  const search = eligible.filter((session) => {
    const key = sessionKeyOf(session);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  search.sort((a, b) => compareSessions(a, b, orderBy, direction));

  const pinned: SessionSummary[] = [];
  const regular: SessionSummary[] = [];
  for (const session of search) {
    if (session.pinned) {
      pinned.push(session);
      continue;
    }
    const matches = matchingFolders(session, folders);
    for (const folder of matches) byFolderId.get(folder.id)!.push(session);
    if (!matches.some((folder) => folder.separate)) regular.push(session);
  }
  return { search, pinned, regular, byFolderId };
}

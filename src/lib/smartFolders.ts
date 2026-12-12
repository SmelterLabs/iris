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

/** Pass filterSessions' eligible rows. Search includes every identity once, even across views. */
export function deriveSmartFolders(
  eligible: readonly SessionSummary[],
  rules: readonly SmartFolderRule[],
  { orderBy, direction }: { orderBy: OrderByDial; direction: OrderDirection },
) {
  const byFolderId = new Map<string, SessionSummary[]>();
  const folders = [];
  for (const rule of rules) {
    const folder = normalizeSmartFolder(rule);
    if (!folder || byFolderId.has(folder.id)) continue;
    const rows: SessionSummary[] = [];
    byFolderId.set(folder.id, rows);
    folders.push({
      prefix: folder.titlePrefix.toLowerCase(),
      separate: !folder.alsoShowInRegular,
      rows,
    });
  }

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
    const title = session.title.trim().toLowerCase();
    let separate = false;
    for (const folder of folders) {
      if (!title.startsWith(folder.prefix)) continue;
      folder.rows.push(session);
      if (folder.separate) separate = true;
    }
    if (!separate) regular.push(session);
  }
  return { search, pinned, regular, byFolderId };
}

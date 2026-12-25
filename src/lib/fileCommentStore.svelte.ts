/**
 * The comments written in the Artifacts tab that are not in a message yet, by chat session and
 * artifact. Kept in memory like the shelf, and apart from it: closing a file, the tab or the
 * rail never loses what was typed.
 */
import { commentText, type CommentAnchor, type FileComment } from './fileComments';

const open = $state<Record<string, FileComment[]>>({});
let nextId = 1;

const keyOf = (sessionKey: string, artifactId: string) => `${sessionKey}\n${artifactId}`;

export function commentsFor(sessionKey: string, artifactId: string): FileComment[] {
  return open[keyOf(sessionKey, artifactId)] ?? [];
}

/** Open the editor of a new comment. An earlier one that was left empty goes away. */
export function startComment(
  sessionKey: string,
  artifactId: string,
  anchor: CommentAnchor,
  version: string,
): string {
  const id = `comment-${nextId++}`;
  const kept = commentsFor(sessionKey, artifactId).filter((comment) => commentText(comment));
  open[keyOf(sessionKey, artifactId)] = [...kept, { id, anchor, body: '', draft: '', version }];
  return id;
}

export function removeComment(id: string): void {
  for (const [key, list] of Object.entries(open)) {
    if (!list.some((comment) => comment.id === id)) continue;
    const next = list.filter((comment) => comment.id !== id);
    if (next.length > 0) open[key] = next;
    else delete open[key];
  }
}

/** What is being typed in a comment's editor; opens the editor. */
export function draftComment(comment: FileComment, text: string): void {
  comment.draft = text;
}

/** Keep what was typed. `version` is the text on screen, when the place is still in it. */
export function saveComment(comment: FileComment, version: string | null): void {
  const text = comment.draft?.trim();
  if (!text) return;
  comment.body = text;
  comment.draft = null;
  if (version) comment.version = version;
}

/** Leave the editor without keeping what was typed; a comment never saved goes away. */
export function cancelComment(comment: FileComment): void {
  if (comment.body) comment.draft = null;
  else removeComment(comment.id);
}

/** Forget the comments of one artifact, once they are in the message box. */
export function clearComments(sessionKey: string, artifactId: string): void {
  delete open[keyOf(sessionKey, artifactId)];
}

/** A session got another key (its first message, another agent): its comments move along. */
export function moveComments(oldSessionKey: string, newSessionKey: string): void {
  if (oldSessionKey === newSessionKey) return;
  const prefix = `${oldSessionKey}\n`;
  for (const [key, list] of Object.entries(open)) {
    if (!key.startsWith(prefix)) continue;
    delete open[key];
    open[`${newSessionKey}\n${key.slice(prefix.length)}`] = list;
  }
}

/** For tests. */
export function resetComments(): void {
  for (const key of Object.keys(open)) delete open[key];
}

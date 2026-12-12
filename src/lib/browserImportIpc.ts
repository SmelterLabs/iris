/**
 * Backend calls of the sign-in import. Desktop app only, like the Browser tab itself; a
 * browser client served by `iris-web` has none of these commands.
 */
import { invoke } from '@tauri-apps/api/core';
import type { ImportListing, ImportSources, ImportSummary } from './browserImport';

/** The browsers found on this computer, or why this build cannot import. */
export function browserImportSources(): Promise<ImportSources> {
  return invoke<ImportSources>('browser_import_sources');
}

/**
 * Read the cookies of one browser. The answer is a list of sites; the cookies stay in the
 * backend. For a Chromium browser this waits for the person to accept the browser's prompt.
 */
export function browserImportRead(sourceId: string): Promise<ImportListing> {
  return invoke<ImportListing>('browser_import_read', { sourceId });
}

/** Copy the cookies of `sites` into the Browser tab; every other cookie that was read is dropped. */
export function browserImportWrite(token: number, sites: string[]): Promise<ImportSummary> {
  return invoke<ImportSummary>('browser_import_write', { token, sites });
}

/** Stop a read that is waiting for the browser and drop everything that was read. */
export function browserImportCancel(): Promise<void> {
  return invoke<void>('browser_import_cancel');
}

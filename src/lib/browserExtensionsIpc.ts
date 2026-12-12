/**
 * Backend calls for the extensions of the Browser tab. Desktop app only, like the tab itself
 * (`browserPaneIpc.ts`).
 *
 * The folder or archive to add is chosen in a system dialog that Rust opens: no path passes
 * through the interface.
 */
import { invoke } from '@tauri-apps/api/core';
import type {
  BrowserExtension,
  BrowserExtensionList,
  BrowserExtensionChange,
  ExtensionMenuEntry,
  ExtensionPage,
  ExtensionSource,
} from './browserExtensions';

/** The added extensions, in the order they were added. Does not start the engine. */
export function listBrowserExtensions(): Promise<BrowserExtensionList> {
  return invoke<BrowserExtensionList>('browser_extensions_list');
}

/**
 * Ask for an unpacked folder or a `.zip`, add the extension in it, and reload the page so
 * the engine loads it. Resolves to null when the dialog was cancelled.
 */
export function addBrowserExtension(source: ExtensionSource): Promise<BrowserExtensionChange | null> {
  return invoke<BrowserExtensionChange | null>('browser_extensions_add', { source });
}

export function setBrowserExtensionEnabled(
  id: string,
  enabled: boolean,
): Promise<BrowserExtensionChange> {
  return invoke<BrowserExtensionChange>('browser_extensions_set_enabled', { id, enabled });
}

/** Remove an extension and delete its folder in the Iris data directory. */
export function removeBrowserExtension(id: string): Promise<BrowserExtensionChange> {
  return invoke<BrowserExtensionChange>('browser_extensions_remove', { id });
}

/** The entries of the pane's extensions menu: every extension that is switched on. */
export function browserExtensionsMenu(): Promise<ExtensionMenuEntry[]> {
  return invoke<ExtensionMenuEntry[]>('browser_extensions_menu');
}

/** Open an extension's pop-up or options page in the pane, as a page. */
export function openBrowserExtensionPage(id: string, page: ExtensionPage): Promise<void> {
  return invoke<void>('browser_extensions_open', { id, page });
}

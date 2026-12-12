/**
 * Extensions of the Browser tab: what the backend reports about them, and the sentences
 * Settings shows after a change, as plain TypeScript.
 *
 * The Browser tab ships without extensions. A user adds their own from an unpacked folder or
 * a `.zip` of one (`browser_extensions.rs`). The engine's extension support is fixed when the
 * engine starts, so a change of what is loaded closes the page and opens it again; every
 * sentence here says so when it happened.
 */

/** One added extension; mirrors `ExtensionInfo` in `browser_extensions.rs`. */
export interface BrowserExtension {
  /** Name of its folder in the Iris data directory; not the id the engine gives it. */
  id: string;
  name: string;
  version: string;
  description: string | null;
  enabled: boolean;
  hasPopup: boolean;
  hasOptions: boolean;
  /** Why it cannot be loaded, when its folder is no longer a valid extension. */
  problem: string | null;
}

/** What a change did to the page in the Browser tab. */
export type ExtensionPaneOutcome =
  /** Nothing the engine loads changed. */
  | 'unchanged'
  /** The page was closed and opened again with the new set of extensions. */
  | 'reloaded'
  /** No page is open; the change applies the next time the Browser tab is shown. */
  | 'next_open'
  /** The change is saved, but the page could not be started again. */
  | 'failed';

/** The list after a change; mirrors `ExtensionChange` in `browser_extensions.rs`. */
export interface BrowserExtensionChange {
  extensions: BrowserExtension[];
  pane: ExtensionPaneOutcome;
  /** The extension the change was about. */
  subject: BrowserExtension | null;
  /** Names of extensions that are switched on but that the engine refused to load. */
  notLoaded: string[];
  /** Set after a removal whose folder could not be deleted yet. */
  folderLeft: boolean;
  /** Why the page could not be started again, when `pane` is `failed`. */
  paneError: string | null;
  /**
   * An engine is running and has not answered for every extension, so nothing is known yet
   * about what it refused. The engine's state when the change answered, whatever the change
   * did to the page.
   */
  loadUnconfirmed: boolean;
}

/** The list as Settings reads it; mirrors `ExtensionList`. */
export interface BrowserExtensionList {
  extensions: BrowserExtension[];
  /**
   * An engine is running and has not answered for every extension yet, so an extension
   * without a problem is not known to have loaded.
   */
  loadPending: boolean;
}

/** One entry of the pane's extensions menu; mirrors `ExtensionMenuEntry`. */
export interface ExtensionMenuEntry {
  id: string;
  name: string;
  hasPopup: boolean;
  hasOptions: boolean;
  /** Whether the running engine loaded it; its pages can only be opened when it did. */
  loaded: boolean;
}

/** The pane's extensions menu; mirrors `ExtensionMenu`. */
export interface ExtensionMenu {
  entries: ExtensionMenuEntry[];
  /**
   * The engine has not answered for every extension yet: an entry that is not loaded is
   * still loading, not refused.
   */
  loadPending: boolean;
}

/** Where an extension is added from. */
export type ExtensionSource = 'folder' | 'zip';

/** A page of an extension that a browser toolbar would open. */
export type ExtensionPage = 'popup' | 'options';

export type ExtensionAction = 'added' | 'removed' | 'enabled' | 'disabled';

/** Said beside the controls, before anything is changed. */
export const EXTENSIONS_RELOAD_NOTE =
  'Adding, removing or switching an extension restarts the page that is open in the Browser tab. ' +
  'Sign-ins that only last until the browser closes end with it, among them imported ones of that kind.';

/**
 * Whether an address is a page of an extension. Such a page exists only inside the engine
 * that loaded the extension, so no other browser can open it.
 */
export function isExtensionPageUrl(url: string): boolean {
  return /^(chrome-)?extension:\/\//i.test(url.trim());
}

/** Shown for as long as the engine's answer about the extensions is out. */
export const EXTENSIONS_LOADING_NOTE =
  'The browser engine is still loading the extensions, so it is not known yet whether each one ' +
  'loaded. This list updates when it has answered.';

function quoted(extension: BrowserExtension | null): string {
  const name = extension?.name.replace(/\s+/g, ' ').trim();
  return name ? `“${name}”` : 'The extension';
}

/** The sentence about the page for a change that touched what the engine loads. */
function paneSentence(action: ExtensionAction, pane: ExtensionPaneOutcome): string {
  if (pane === 'reloaded') {
    return action === 'added' || action === 'enabled'
      ? 'The page in the Browser tab was reloaded to load it.'
      : 'The page in the Browser tab was reloaded without it.';
  }
  if (pane === 'next_open' && (action === 'added' || action === 'enabled')) {
    return 'It loads the next time the Browser tab is opened.';
  }
  return '';
}

export interface ExtensionChangeSummary {
  /**
   * `warn` when something did not go all the way: an extension the engine refused, a folder
   * left, a page that did not start again.
   */
  tone: 'ok' | 'warn';
  text: string;
}

/** What Settings says after a change of the list. */
export function describeExtensionChange(
  action: ExtensionAction,
  change: BrowserExtensionChange,
): ExtensionChangeSummary {
  const subject = quoted(change.subject);
  const parts: string[] = [];
  let tone: ExtensionChangeSummary['tone'] = 'ok';

  if (action === 'added') parts.push(`Added ${subject}.`);
  else if (action === 'enabled') parts.push(`${subject} is on.`);
  else if (action === 'disabled') parts.push(`${subject} is off.`);
  else if (change.folderLeft) {
    tone = 'warn';
    parts.push(
      `Removed ${subject}. Its folder is still in use and is deleted the next time Iris starts.`,
    );
  } else parts.push(`Removed ${subject} and deleted its folder.`);

  const pane = paneSentence(action, change.pane);
  if (pane) parts.push(pane);

  if (change.pane === 'failed') {
    // The change itself is saved; only the page is missing, and opening the tab again starts it.
    tone = 'warn';
    const reason = change.paneError?.replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
    parts.push(
      `The change is saved, but the Browser tab could not start its page again${reason ? `: ${reason}` : ''}.` +
        ' Close the workspace rail and open it again to retry.',
    );
  }

  // Settings shows a standing note while the engine's answer is out (`loadUnconfirmed`);
  // the change only must not look like a clean one.
  if (change.loadUnconfirmed) tone = 'warn';

  if (change.notLoaded.length > 0) {
    tone = 'warn';
    parts.push(`The browser engine did not load: ${change.notLoaded.join(', ')}.`);
  }
  return { tone, text: parts.join(' ') };
}

/** The line under an extension's name in Settings. */
export function extensionStatus(extension: BrowserExtension): string {
  if (extension.problem) return extension.problem;
  const pages = [extension.hasPopup ? 'pop-up' : null, extension.hasOptions ? 'options page' : null]
    .filter(Boolean)
    .join(' and ');
  return pages ? `Has a ${pages}, opened from the extensions menu of the Browser tab.` : '';
}

/** Why a menu entry cannot open a page, or null when it can. */
export function menuEntryNote(entry: ExtensionMenuEntry, loadPending = false): string | null {
  // Not loaded while the engine is still answering is not a refusal.
  if (!entry.loaded && loadPending) return 'The browser engine is still loading this extension.';
  if (!entry.loaded) return 'The browser engine did not load this extension.';
  if (!entry.hasPopup && !entry.hasOptions) return 'This extension has no page to open.';
  return null;
}

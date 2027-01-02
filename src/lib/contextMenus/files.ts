/**
 * Right-click on a file: an entry of the Files tab, and a web page wherever Iris lists or links
 * one. `FileExplorerTab.svelte` supplies the actions of its entries, which are the ones its row
 * buttons and toolbar already run; this only decides which items are shown, in which order and
 * in which state.
 */
import { detectArtifactFormat, isAbsoluteArtifactPath, openInArtifacts } from '../artifacts';
import { artifactFileActions } from '../artifactsIpc';
import { reportMenuProblem, type MenuEntry, type MenuSource } from '../contextMenu.svelte';
import { mediaBasename } from '../inlineMedia';

/** A file that may be a web page, and where it is. */
export interface FileLocation {
  agentId: string;
  path: string;
  /** Folder a relative path is looked up in. */
  base: string | null;
  /** The file is on the computer Iris runs on. */
  local: boolean;
}

/** Open a web page in the default browser. Left out for any other file and outside the desktop app. */
function openInBrowserItem({ agentId, path, base, local }: FileLocation): MenuEntry {
  const { openInBrowser } = artifactFileActions;
  if (!openInBrowser || detectArtifactFormat(path).kind !== 'html') return null;
  const reason = !local
    ? 'Only pages on this computer can be opened in the browser'
    : !base && !isAbsoluteArtifactPath(path)
      ? 'This relative path needs a project folder'
      : undefined;
  return {
    id: 'open-browser',
    label: 'Open in browser',
    icon: 'globe',
    disabled: reason !== undefined,
    title: reason,
    run: async () => {
      try {
        await openInBrowser(agentId, path, base);
      } catch (err) {
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        reportMenuProblem(detail || 'The page could not be opened in the browser.');
      }
    },
  };
}

/** The two places a web page opens in. Empty for any other file, and where there is only one. */
export function webPageMenuItems(file: FileLocation): MenuEntry[] {
  const browser = openInBrowserItem(file);
  if (!browser) return [];
  const { agentId, path, base } = file;
  return [
    {
      id: 'open',
      label: 'Open in Artifacts',
      icon: 'eye',
      run: () => void openInArtifacts({ agentId, path, base }),
    },
    browser,
  ];
}

/** Right-click on a row that stands for a file. Only a web page has a menu. */
export function webPageMenu(file: FileLocation): MenuSource {
  return {
    label: `Actions for ${mediaBasename(file.path)}`,
    exclusive: true,
    desktopOnly: true,
    items: () => webPageMenuItems(file),
  };
}

export interface FileEntryMenuInput {
  kind: 'file' | 'folder';
  location: FileLocation;
  /** A file the Artifacts tab has a viewer for. */
  canOpen: boolean;
  /** A chat is on screen to attach to. */
  canAttach: boolean;
  /** The file manager can be opened here: the desktop app, and a folder on this computer. */
  canReveal: boolean;
  /** Why the file manager cannot be opened, when it cannot. */
  revealTitle: string;
  /** False leaves the item out: on a phone it could never work. */
  offerReveal?: boolean;
}

export interface FileEntryMenuActions {
  open: () => void;
  attach: () => void;
  copyPath: () => void | Promise<void>;
  copyRelativePath: () => void | Promise<void>;
  /** Show only this folder in the tree. */
  browse: () => void;
  /** Show the folder (a file's own folder) in the platform file manager. */
  reveal: () => void | Promise<void>;
}

export function revealMenuItem(
  input: Pick<FileEntryMenuInput, 'canReveal' | 'revealTitle'>,
  run: FileEntryMenuActions['reveal'],
): MenuEntry {
  return {
    id: 'reveal',
    label: 'Reveal in file manager',
    icon: 'external',
    disabled: !input.canReveal,
    title: input.canReveal ? undefined : input.revealTitle,
    run,
  };
}

export function fileEntryMenuItems(input: FileEntryMenuInput, actions: FileEntryMenuActions): MenuEntry[] {
  const folder = input.kind === 'folder';
  return [
    !folder && {
      id: 'open',
      label: 'Open in Artifacts',
      icon: 'eye',
      disabled: !input.canOpen,
      title: input.canOpen ? undefined : 'Iris has no viewer for this kind of file',
      run: actions.open,
    },
    !folder && openInBrowserItem(input.location),
    {
      id: 'attach',
      label: 'Attach to chat',
      icon: 'upload',
      disabled: !input.canAttach,
      title: input.canAttach ? undefined : 'Open a chat to attach files',
      run: actions.attach,
    },
    { separator: true },
    { id: 'copy-absolute', label: 'Copy path', icon: 'copy', run: actions.copyPath },
    { id: 'copy-relative', label: 'Copy relative path', run: actions.copyRelativePath },
    { separator: true },
    folder && { id: 'browse', label: 'Show only this folder', icon: 'folder', run: actions.browse },
    input.offerReveal !== false && revealMenuItem(input, actions.reveal),
  ];
}

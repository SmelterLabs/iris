/**
 * Right-click on an entry of the Files tab. `FileExplorerTab.svelte` supplies the actions,
 * which are the ones its row buttons and toolbar already run; this only decides which items
 * are shown, in which order and in which state.
 */
import type { MenuEntry } from '../contextMenu.svelte';

export interface FileEntryMenuInput {
  kind: 'file' | 'folder';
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

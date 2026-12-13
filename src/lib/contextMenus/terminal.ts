/**
 * Right-click in the Terminal tab: on a terminal and on a shell's sub-tab.
 * `TerminalTab.svelte` supplies the actions; they are the ones its toolbar, its sub-tab
 * strip and its keyboard handling already run.
 */
import type { MenuEntry } from '../contextMenu.svelte';
import { detectPlatform, formatChord } from '../shortcuts';

export interface TerminalMenuInput {
  hasSelection: boolean;
  /** The shell takes input: it has started and has not ended. */
  running: boolean;
  /** A chat is on screen to send text to. */
  canSend: boolean;
}

export interface TerminalMenuActions {
  copy: () => void;
  paste: () => void | Promise<void>;
  clear: () => void;
  sendSelection: () => void;
  newShell: () => void;
  /** Asks for confirmation itself while the shell is running. */
  endShell: () => void | Promise<void>;
}

function chord(key: string): string {
  // In a terminal the plain chord belongs to the shell (Ctrl+C interrupts).
  return formatChord({ key, mod: true, shift: true }, detectPlatform());
}

export function terminalMenuItems(input: TerminalMenuInput, actions: TerminalMenuActions): MenuEntry[] {
  return [
    {
      id: 'copy',
      label: 'Copy',
      icon: 'copy',
      shortcut: chord('c'),
      disabled: !input.hasSelection,
      title: input.hasSelection ? undefined : 'Select text in the terminal first',
      run: actions.copy,
    },
    {
      id: 'paste',
      label: 'Paste',
      icon: 'clipboard',
      shortcut: formatChord({ key: 'v', mod: true }, detectPlatform()),
      disabled: !input.running,
      title: input.running ? undefined : 'This shell has ended',
      run: actions.paste,
    },
    {
      id: 'send-selection',
      label: 'Send selection to chat',
      icon: 'quote',
      disabled: !input.canSend || !input.hasSelection,
      title: !input.canSend
        ? 'Open a session to send terminal text to its chat'
        : input.hasSelection
          ? 'Add the selected text to the message you are writing, as a code block'
          : 'Select text in the terminal first',
      run: actions.sendSelection,
    },
    { separator: true },
    { id: 'clear', label: 'Clear', run: actions.clear },
    { id: 'new-shell', label: 'New shell', icon: 'plus', run: actions.newShell },
    { separator: true },
    shellEndItem(input.running, actions.endShell),
  ];
}

/** What a right-click on a shell's sub-tab offers. */
export function shellTabMenuItems(
  running: boolean,
  actions: Pick<TerminalMenuActions, 'newShell' | 'endShell'>,
): MenuEntry[] {
  return [
    { id: 'new-shell', label: 'New shell', icon: 'plus', run: actions.newShell },
    { separator: true },
    shellEndItem(running, actions.endShell),
  ];
}

function shellEndItem(running: boolean, run: () => void | Promise<void>): MenuEntry {
  return {
    id: 'end-shell',
    // A shell that has ended only has its sub-tab left to close.
    label: running ? 'End shell' : 'Close shell tab',
    icon: 'close',
    destructive: true,
    run,
  };
}

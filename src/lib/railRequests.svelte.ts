/**
 * One-shot requests to a tab of the right rail from outside it: show a folder in the Files
 * tab, put text on a shell's command line in the Terminal tab.
 *
 * A tab's body is imported only when its tab is first shown, so the asker cannot call it.
 * It leaves the request here and opens the rail on the tab; the body takes the request once
 * it can act on it. Taking a request removes it, so it is never acted on twice, and a newer
 * request replaces one that was not taken yet. Nothing here is saved.
 */
const pending = $state<{ filesFolder: string | null; terminalInput: string | null }>({
  filesFolder: null,
  terminalInput: null,
});

export const railRequests = {
  /** The folder the Files tab is asked to show, if any. Reading it does not take it. */
  get filesFolder(): string | null {
    return pending.filesFolder;
  },

  /** The text the Terminal tab is asked to put on a command line, if any. */
  get terminalInput(): string | null {
    return pending.terminalInput;
  },

  showFolderInFiles(path: string): void {
    pending.filesFolder = path.trim() || null;
  },

  sendToTerminal(text: string): void {
    pending.terminalInput = text.trim() ? text : null;
  },

  takeFilesFolder(): string | null {
    const path = pending.filesFolder;
    pending.filesFolder = null;
    return path;
  },

  takeTerminalInput(): string | null {
    const text = pending.terminalInput;
    pending.terminalInput = null;
    return text;
  },

  clear(): void {
    pending.filesFolder = null;
    pending.terminalInput = null;
  },
};

/**
 * Text as it is put on a command line: line ends as the terminal expects them, and no line
 * end after the last line, so nothing runs before the user presses Enter.
 */
export function terminalInputText(text: string): string {
  return text.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

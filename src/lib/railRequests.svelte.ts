/**
 * One-shot requests to a tab of the right rail from outside it: show a folder in the Files
 * tab, prepare a Terminal command or reveal a background task in Agents.
 *
 * A tab's body is imported only when its tab is first shown, so the asker cannot call it.
 * It leaves the request here and opens the rail on the tab; the body takes the request once
 * it can act on it. Taking a request removes it, so it is never acted on twice, and a newer
 * request replaces one that was not taken yet. Nothing here is saved.
 */
import { trimEndSlashes } from './sessions';

// The drawer belongs to one chat. A lazy tab must never replay its selection
// in a different chat, even when the same gateway task appears in both lists.
interface TaskRequest {
  agentId: string;
  sessionId: string;
  hostId: string;
  key: string;
}

let task = $state<TaskRequest | null>(null);

const pending = $state<{
  filesFolder: string | null;
  terminalInput: string | null;
  contextUsage: boolean;
  sessionChanges: boolean;
  sessionChangesFile: string | null;
}>({
  filesFolder: null,
  terminalInput: null,
  contextUsage: false,
  sessionChanges: false,
  sessionChangesFile: null,
});

export const railRequests = {
  get task() {
    return task;
  },

  showTask(request: TaskRequest) {
    task = request;
  },

  clearTask() {
    task = null;
  },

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

  /** Whether the Environment tab is asked to open the Context & Usage drill-down. */
  get contextUsage(): boolean {
    return pending.contextUsage;
  },

  openContextUsage(): void {
    pending.contextUsage = true;
  },

  takeContextUsage(): boolean {
    const requested = pending.contextUsage;
    pending.contextUsage = false;
    return requested;
  },

  /** Whether the Changes tab is asked to show the files of this session. */
  get sessionChanges(): boolean {
    return pending.sessionChanges;
  },

  /** Optional file path to focus when the Changes tab switches to this session's files. */
  get sessionChangesFile(): string | null {
    return pending.sessionChangesFile;
  },

  showSessionChanges(path?: string | null): void {
    pending.sessionChanges = true;
    pending.sessionChangesFile = path?.trim() || null;
  },

  takeSessionChanges(): boolean {
    const requested = pending.sessionChanges;
    pending.sessionChanges = false;
    return requested;
  },

  takeSessionChangesFile(): string | null {
    const path = pending.sessionChangesFile;
    pending.sessionChangesFile = null;
    return path;
  },

  clear(): void {
    task = null;
    pending.filesFolder = null;
    pending.terminalInput = null;
    pending.contextUsage = false;
    pending.sessionChanges = false;
    pending.sessionChangesFile = null;
  },
};

/** Control characters other than tab and line ends. A terminal acts on them instead of showing them. */
const CONTROLS = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

/** Text a terminal may be given: nothing in it presses a key or ends a paste early. */
export function withoutControls(text: string): string {
  return text.replace(CONTROLS, '');
}

/**
 * Text as it is put on a command line: line ends as the terminal expects them, and no line
 * end after the last line, so nothing runs before the user presses Enter.
 */
export function terminalInputText(text: string): string {
  return trimEndSlashes(withoutControls(text.replace(/\r\n?/g, '\n')), '\n');
}

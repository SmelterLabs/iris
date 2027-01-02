/**
 * Right-click in the chat: a message, selected text, a code block, a picture, an attached
 * file, the composer and its model button. `ChatWorkspace.svelte` supplies the actions;
 * nothing here keeps state of its own.
 */
import type { MenuArea, MenuContext, MenuEntry, MenuSource } from '../contextMenu.svelte';
import { openContextMenu, registerMenuArea } from '../contextMenu.svelte';
import { SAVED_REQUEST_MAX_CHARS } from '../savedRequests';
import { codeBlockText } from '../codeBlock';
import { detectPlatform, formatChord } from '../shortcuts';
import { canCopyImage, copyImage, copyText } from './clipboard';
import type { FavoriteModel } from '../types';
import { editableMenuItems, pasteClipboardText } from './editable';
import { isAbsoluteArtifactPath } from '../artifacts';
import type { FileExplorerBackend } from '../fileExplorerIpc';
import { revealMenuItem, webPageMenuItems } from './files';

export interface ChatMenuActions {
  files?: {
    agentId: string;
    hostId: string;
    local: boolean;
    base: string | null;
    openFolder: FileExplorerBackend['openFolder'];
  };
  /** Add quoted text to the message being written. */
  quote: (text: string) => void;
  /** Start a new session whose message begins with the quoted text. Absent: no item. */
  askInNewSession?: ((text: string) => void) | null;
  /** Show a problem beside the composer. */
  report: (message: string) => void;
  /** The composer's own paste: copied files and pictures become attachments. */
  paste: () => void | Promise<void>;
  /** Entries of the attach menu the composer's right-click repeats. */
  attach: () => MenuEntry[];
  /** Put code on the command line of the Terminal tab. Absent where there is no terminal. */
  sendToTerminal?: ((code: string) => void) | null;
  /** Save code as a file the user names; `language` is the block's label. Absent: no item. */
  saveAsFile?: ((code: string, language: string) => void | Promise<void>) | null;
  /**
   * Save a message of the user as a request: for the chat's project (null: the chat has no
   * folder) or for every project. Absent: no item.
   */
  saveRequest?: {
    projectName: string | null;
    save: (text: string, scope: 'project' | 'every') => void | Promise<void>;
  } | null;
  /** What a right-click on the composer's model button offers. Absent: no menu there. */
  model?: (() => MenuEntry[]) | null;
}

export interface ModelMenuInput {
  /** The model the session runs on, with its provider; null when neither is known yet. */
  current: FavoriteModel | null;
  /** How the model reads in the interface. */
  modelName: string;
  agentName: string;
  isFavorite: boolean;
  /** The agent's own default model already is this one. */
  isAgentDefault: boolean;
  /** A change is being saved. */
  busy: boolean;
}

export interface ModelMenuActions {
  /** Open the model picker. */
  switchModel: () => void;
  /** Make the current model the one new sessions of this agent start on. Absent: no item. */
  setAgentDefault?: ((model: FavoriteModel) => void | Promise<void>) | null;
  toggleFavorite: (model: FavoriteModel) => void | Promise<void>;
}

/** What a right-click on the composer's model button offers. */
export function modelMenuItems(input: ModelMenuInput, actions: ModelMenuActions): MenuEntry[] {
  const current = input.current;
  const setDefault = actions.setAgentDefault;
  return [
    { id: 'switch-model', label: 'Switch model…', icon: 'refresh', run: actions.switchModel },
    { separator: true },
    current &&
      setDefault && {
        id: 'set-agent-default',
        label: `Set as default for ${input.agentName}`,
        icon: 'check',
        disabled: input.isAgentDefault || input.busy,
        title: input.isAgentDefault
          ? `${input.modelName} already is the default model of ${input.agentName}`
          : `New sessions with ${input.agentName} start on ${input.modelName}`,
        run: () => setDefault(current),
      },
    current && {
      id: 'toggle-favorite',
      label: input.isFavorite ? 'Remove from favorites' : 'Add to favorites',
      icon: 'star',
      disabled: input.busy,
      run: () => actions.toggleFavorite(current),
    },
  ];
}

/** Text as a Markdown quote, ready to be answered underneath. */
export function quoteMarkdown(text: string): string {
  return text
    .trim()
    .split(/\r?\n/)
    .map((line) => (line ? `> ${line}` : '>'))
    .join('\n');
}

const copyChord = () => formatChord({ key: 'c', mod: true }, detectPlatform());

/** Run an action; a failure is shown instead of being lost. */
function guarded(actions: Pick<ChatMenuActions, 'report'>, failure: string, run: () => void | Promise<void>) {
  return async () => {
    try {
      await run();
    } catch {
      actions.report(failure);
    }
  };
}

function selectionItems(selection: string, actions: ChatMenuActions): MenuEntry[] {
  if (!selection) return [];
  const ask = actions.askInNewSession;
  return [
    {
      id: 'copy',
      label: 'Copy',
      icon: 'copy',
      shortcut: copyChord(),
      run: guarded(actions, 'Could not copy the selection.', () => copyText(selection)),
    },
    { id: 'quote-selection', label: 'Quote in reply', icon: 'quote', run: () => actions.quote(selection) },
    ask && {
      id: 'ask-new-session',
      label: 'Ask about this in a new session',
      icon: 'plus',
      run: () => ask(selection),
    },
  ];
}

/** The text a reader sees in a rendered element, without the headers of its code blocks. */
export function visibleText(el: Element): string {
  if (!(el instanceof HTMLElement) || typeof el.innerText !== 'string') {
    // Nothing is laid out here: read the text of a copy without the headers.
    const copy = el.cloneNode(true) as Element;
    for (const node of copy.querySelectorAll('.iris-code-header')) node.remove();
    return (copy.textContent ?? '').trim();
  }
  const chrome = [...el.querySelectorAll<HTMLElement>('.iris-code-header')];
  const previous = chrome.map((node) => node.style.display);
  for (const node of chrome) node.style.display = 'none';
  try {
    return el.innerText.trim();
  } finally {
    chrome.forEach((node, index) => (node.style.display = previous[index]));
  }
}

export interface MessageMenuInput {
  kind: 'user' | 'reply';
  /** The message as written: plain text of the user's, Markdown of the agent's. */
  text: string;
  /** "Fork from here" for this message; absent when the session cannot fork by message. */
  fork?: { reason: string | null; busy: boolean; run: () => void } | null;
}

/** Ask, every time, which chats a request is saved for. */
function askRequestScope(
  text: string,
  { projectName, save }: NonNullable<ChatMenuActions['saveRequest']>,
  at: { x: number; y: number; viaKeyboard: boolean },
): void {
  openContextMenu({
    ...at,
    label: 'Save this request for',
    heading: true,
    items: [
      {
        id: 'save-project',
        label: projectName === null ? 'This project only' : `${projectName} only`,
        icon: 'folder',
        disabled: projectName === null,
        title: projectName === null ? 'This chat has no project folder' : undefined,
        run: () => save(text, 'project'),
      },
      { id: 'save-every', label: 'Every project', icon: 'layers', run: () => save(text, 'every') },
    ],
  });
}

/** The path an element of the chat carries in a data attribute, or null. */
function decodePath(encoded: string | undefined): string | null {
  try {
    return encoded ? decodeURIComponent(encoded) : null;
  } catch {
    return null;
  }
}

function linkedPathItems(target: Element, { files, report }: ChatMenuActions): MenuEntry[] {
  const link = target.closest<HTMLElement>('.iris-md :is([data-artifact-path], [data-reveal-path])');
  const path = decodePath(link?.dataset.artifactPath ?? link?.dataset.revealPath);
  // Where a name alone leads is known once the file is open; the viewer has these actions then.
  if (!files || !path || link?.dataset.byName !== undefined) return [];
  const { agentId, hostId, local, base, openFolder } = files;
  const reason = !openFolder
    ? 'Opening the file manager needs the Iris desktop app'
    : !local || !hostId || !agentId
      ? 'Only paths on this computer can be revealed'
      : !base && !isAbsoluteArtifactPath(path)
        ? 'This relative path needs a project folder'
        : '';
  return [
    ...webPageMenuItems({ agentId, path, base, local }),
    revealMenuItem({ canReveal: !reason, revealTitle: reason }, async () => {
      if (reason || !openFolder) return;
      try {
        await openFolder(agentId, path, { selectHostId: hostId, base });
      } catch (err) {
        const detail = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
        report(detail || 'Could not reveal the linked file or folder.');
      }
    }),
    { separator: true },
  ];
}

/** What a right-click on one message offers. */
export function messageMenu(input: () => MessageMenuInput, actions: () => ChatMenuActions): MenuSource {
  return {
    label: 'Message',
    exclusive: true,
    desktopOnly: true,
    items: ({ element, target, selection, x, y, viaKeyboard }: MenuContext) => {
      const message = input();
      const act = actions();
      const body = element.querySelector('.iris-md');
      const plain = () => (message.kind === 'reply' && body ? visibleText(body) : message.text);
      const hasText = message.text.trim().length > 0;
      const fork = message.fork;
      const request = message.kind === 'user' ? act.saveRequest : null;
      const tooLong = message.text.length > SAVED_REQUEST_MAX_CHARS;
      return [
        ...linkedPathItems(target, act),
        ...selectionItems(selection, act),
        { separator: true },
        hasText && {
          id: 'copy-message',
          label: 'Copy message',
          icon: 'copy',
          run: guarded(act, 'Could not copy the message.', () => copyText(plain())),
        },
        hasText &&
          message.kind === 'reply' && {
            id: 'copy-markdown',
            label: 'Copy as Markdown',
            icon: 'code',
            run: guarded(act, 'Could not copy the message.', () => copyText(message.text)),
          },
        hasText &&
          !selection && {
            id: 'quote-message',
            label: 'Quote in reply',
            icon: 'quote',
            run: () => act.quote(plain()),
          },
        hasText &&
          request && {
            id: 'save-request',
            label: 'Save request',
            icon: 'bookmark',
            disabled: tooLong,
            title: tooLong ? 'This message is too long to save as a request' : undefined,
            run: () => askRequestScope(message.text, request, { x, y, viaKeyboard }),
          },
        fork && {
          id: 'fork-here',
          label: 'Fork from here',
          icon: 'fork',
          disabled: fork.busy || fork.reason !== null,
          title: fork.reason ?? 'Start a new session from the conversation up to this message',
          run: fork.run,
        },
      ];
    },
  };
}

/** The areas of the chat a selector can name. Returns the undo. */
export function registerChatMenus(actions: () => ChatMenuActions): () => void {
  const areas: MenuArea[] = [
    {
      id: 'chat.code',
      selector: '.iris-code-block',
      label: 'Code',
      items: ({ element }) => {
        const code = codeBlockText(element);
        if (code === null) return null;
        const act = actions();
        const language = element.getAttribute('data-language') ?? '';
        const toTerminal = act.sendToTerminal;
        const save = act.saveAsFile;
        return [
          {
            id: 'copy-code',
            label: 'Copy code',
            icon: 'code',
            run: guarded(act, 'Could not copy the code.', () => copyText(code)),
          },
          toTerminal && {
            id: 'send-to-terminal',
            label: 'Send to terminal',
            title: 'Put this code on the command line of the Terminal tab. One line waits for Enter; Iris asks before several lines are run.',
            run: () => toTerminal(code),
          },
          save && {
            id: 'save-as-file',
            label: 'Save as file…',
            icon: 'file',
            run: guarded(act, 'Could not save the file.', () => save(code, language)),
          },
        ];
      },
    },
    {
      id: 'chat.image',
      selector: '[data-transcript-scroll] img',
      label: 'Picture',
      exclusive: true,
      desktopOnly: true,
      items: ({ element }) => {
        const img = element as HTMLImageElement;
        const opener = img.closest('button');
        const local = /^(data|blob):/i.test(img.currentSrc || img.src);
        return [
          opener && { id: 'open-preview', label: 'Open preview', icon: 'eye', run: () => opener.click() },
          local &&
            canCopyImage() && {
              id: 'copy-image',
              label: 'Copy image',
              icon: 'copy',
              run: guarded(actions(), 'Could not copy the picture.', () => copyImage(img)),
            },
          !local && {
            id: 'copy-image-address',
            label: 'Copy image address',
            icon: 'link',
            run: guarded(actions(), 'Could not copy the address.', () => copyText(img.src)),
          },
        ];
      },
    },
    {
      id: 'chat.attachment',
      selector: '[data-transcript-scroll] :is(button[data-sent-file], button.iris-media-file-btn)',
      label: 'Attachment',
      exclusive: true,
      items: ({ element }) => {
        const button = element as HTMLButtonElement;
        const sent = button.matches('[data-sent-file]');
        const path = decodePath(
          button.dataset.sentPath ?? button.closest<HTMLElement>('.iris-media-slot')?.dataset.mediaPath,
        );
        const files = actions().files;
        const page = files && path ? webPageMenuItems({ ...files, path }) : [];
        return [
          // A web page in a reply already opens in Artifacts, which its own items say.
          (sent || page.length === 0) && {
            id: 'open-attachment',
            label: sent ? 'Open preview' : 'Open',
            icon: 'eye',
            title: button.title || undefined,
            run: () => button.click(),
          },
          ...page,
        ];
      },
    },
    {
      // Selected text outside a message bubble (the activity between messages).
      id: 'chat.selection',
      selector: '[data-transcript-scroll]',
      label: 'Selection',
      exclusive: true,
      desktopOnly: true,
      items: ({ selection }) => selectionItems(selection, actions()),
    },
    {
      id: 'chat.composer',
      selector: '[data-composer] textarea, [data-composer] [contenteditable="plaintext-only"]',
      label: 'Message',
      priority: 1,
      exclusive: true,
      desktopOnly: true,
      items: ({ element }) => {
        const act = actions();
        const field = element as HTMLElement;
        return [
          ...editableMenuItems(field, { paste: act.paste, plainPaste: true }).map((entry) =>
            entry && 'id' in entry && entry.id === 'paste-plain'
              ? {
                  ...entry,
                  run: guarded(act, 'Could not read the clipboard.', () => pasteClipboardText(field)),
                }
              : entry,
          ),
          { separator: true },
          ...act.attach(),
        ];
      },
    },
    {
      id: 'chat.model',
      selector: '[data-composer] [data-model-picker-trigger]',
      label: 'Model',
      exclusive: true,
      items: () => actions().model?.() ?? null,
    },
  ];
  const undo = areas.map(registerMenuArea);
  return () => undo.forEach((remove) => remove());
}

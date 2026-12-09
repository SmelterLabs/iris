/**
 * The one way Iris asks "are you sure?".
 *
 * `confirmDialog(...)` shows the themed dialog rendered by `ConfirmDialogHost.svelte`
 * (mounted once in `App.svelte`) and resolves to `true` when the action is confirmed and
 * `false` when it is cancelled. The webview's own confirm, alert and prompt popups are not
 * used anywhere in the app; `nativeDialogs.test.ts` fails if one reappears.
 */
import { tick } from 'svelte';

export interface ConfirmDialogOptions {
  /** A short question naming the action, for example "Delete session?". */
  title: string;
  /** One line saying what is affected. Name the item with `quoteSubject`. */
  message: string;
  /** A short consequence line, only where it is true ("This cannot be undone."). */
  detail?: string;
  /** The action verb ("Delete"). Never "OK". */
  confirmLabel: string;
  cancelLabel?: string;
  /** Danger colour on the confirm button, and initial focus on Cancel. */
  destructive?: boolean;
  /**
   * Where focus goes when the dialog closes. Defaults to the element focused when the
   * dialog was requested; pass it when that element is about to disappear (a menu item).
   */
  returnFocus?: HTMLElement | null;
}

export interface PendingConfirm {
  id: number;
  options: ConfirmDialogOptions;
}

/** The dialog on screen, if any. Read by `ConfirmDialogHost.svelte`. */
export const confirmDialogState = $state<{ current: PendingConfirm | null }>({ current: null });

let nextId = 1;
let resolveCurrent: ((confirmed: boolean) => void) | null = null;
let returnFocusTo: HTMLElement | null = null;

/**
 * Ask for confirmation. Only one dialog is shown at a time: a request made while another
 * is open cancels the earlier one (it resolves to `false`) and takes its place.
 */
export function confirmDialog(options: ConfirmDialogOptions): Promise<boolean> {
  if (resolveCurrent) {
    // The earlier dialog's return target stays: it is where the user was before any dialog.
    resolveCurrent(false);
  } else {
    const active = typeof document === 'undefined' ? null : document.activeElement;
    returnFocusTo = options.returnFocus ?? (active instanceof HTMLElement ? active : null);
  }
  return new Promise<boolean>((resolve) => {
    resolveCurrent = resolve;
    confirmDialogState.current = { id: nextId++, options };
  });
}

/** Close the open dialog with the given answer. Does nothing when no dialog is open. */
export function settleConfirmDialog(confirmed: boolean): void {
  const resolve = resolveCurrent;
  if (!resolve) return;
  const target = returnFocusTo;
  resolveCurrent = null;
  returnFocusTo = null;
  confirmDialogState.current = null;
  resolve(confirmed);
  // After the dialog has left the page, unless the caller already opened the next one.
  void tick().then(() => {
    if (!resolveCurrent && target?.isConnected) target.focus();
  });
}

/** Longest item name shown in a dialog before it is cut with an ellipsis. */
export const SUBJECT_MAX_LENGTH = 120;

/**
 * An item name ready for a dialog sentence: in quotes, whitespace collapsed, and cut to
 * `SUBJECT_MAX_LENGTH` characters. An empty name becomes `fallback` (for example
 * "This session"), unquoted.
 */
export function quoteSubject(name: string | null | undefined, fallback: string): string {
  const clean = (name ?? '').replace(/\s+/g, ' ').trim();
  if (!clean) return fallback;
  const chars = [...clean];
  const shown =
    chars.length > SUBJECT_MAX_LENGTH
      ? `${chars.slice(0, SUBJECT_MAX_LENGTH).join('').trimEnd()}…`
      : clean;
  return `“${shown}”`;
}

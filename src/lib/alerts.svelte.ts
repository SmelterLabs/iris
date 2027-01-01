/**
 * Alerts of the computer (system notifications): what is worth one, and whether they can be
 * shown at all. `App.svelte` decides when, `AlertSettings.svelte` explains what stands in the way.
 */
import { getCurrentWindow } from '@tauri-apps/api/window';
import { isRunTerminal } from './runs';
import { invokeCommand, isTauriRuntime } from './transport';
import type { ActiveRunState } from './types';

/** The kinds that can be turned off, in the order Settings lists them. */
export const ALERT_KINDS = ['waiting', 'finished', 'failed'] as const;
export type AlertKind = (typeof ALERT_KINDS)[number];

/** Work that took at least this long raises an alert when it finishes. */
export const LONG_WORK_MS = 2 * 60_000;
const BODY_LIMIT = 200;

/** Lenient reader of `ui.mutedAlerts`: the kinds turned off, without unknown ones. */
export function parseMutedAlerts(value: unknown): AlertKind[] {
  return Array.isArray(value) ? ALERT_KINDS.filter((kind) => value.includes(kind)) : [];
}

/** The first line with words in it, without the marks Markdown puts around them. */
export function firstLine(text: string | null | undefined): string {
  for (const raw of (text ?? '').split('\n')) {
    if (/^\s*(```|~~~)/.test(raw)) continue;
    const line = raw
      .replace(/^[\s>]*(?:#{1,6}\s+|[-*+]\s+|\d+[.)]\s+)?/, '')
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1')
      .replace(/\*\*|__|`/g, '')
      .trim();
    if (/[\p{L}\p{N}]/u.test(line)) {
      return line.length > BODY_LIMIT ? `${line.slice(0, BODY_LIMIT - 1)}…` : line;
    }
  }
  return '';
}

/** The answer itself: what the agent wrote last, not what it said between two tools. */
function replyOf(run: ActiveRunState): string {
  const texts = run.parts.flatMap((part) => (part.kind === 'text' && part.text.trim() ? [part.text] : []));
  return texts[texts.length - 1] ?? run.content;
}

export interface WorkAlert {
  kind: 'finished' | 'failed';
  title: string;
  body: string;
}

/**
 * The alert for a turn that has ended: every failure, and work that ran long. Null for a short
 * reply and for a turn the user stopped.
 */
export function workAlert(run: ActiveRunState, agentName: string): WorkAlert | null {
  if (!isRunTerminal(run.status) || run.status === 'cancelled') return null;
  if (run.status !== 'completed') {
    const body = firstLine(run.error) || firstLine(replyOf(run)) || 'The work stopped before it was done.';
    return { kind: 'failed', title: `Failed · ${agentName}`, body };
  }
  const ranMs = (run.endedAt ?? run.updatedAt) - (run.timing.sentAt ?? run.startedAt);
  if (ranMs < LONG_WORK_MS) return null;
  return { kind: 'finished', title: `Finished · ${agentName}`, body: firstLine(replyOf(run)) || 'The work is done.' };
}

/**
 * Whether this window can show alerts: `ready`, `ask` (nobody was asked yet), `blocked` (the
 * answer was no), `insecure` (browsers allow them on https and localhost only) or `unsupported`.
 * Windows turns its notifications off for Iris (`off-app`), for every app (`off-all`) or by an
 * administrator's rule (`off-policy`).
 */
export type AlertAccess =
  | 'ready' | 'ask' | 'blocked' | 'insecure' | 'unsupported'
  | 'off-app' | 'off-all' | 'off-policy';

/** The Windows app shows the system's own notifications (`toasts.rs`), not those of the page. */
function usesToasts(): boolean {
  return isTauriRuntime() && /Windows/.test(navigator.userAgent);
}

/** What the system says now. */
export async function checkAlertAccess(): Promise<AlertAccess> {
  return usesToasts() ? await invokeCommand<AlertAccess>('toast_access') : alertAccess();
}

/** What the page knows by itself. In the Windows app only `checkAlertAccess` knows of a block. */
export function alertAccess(): AlertAccess {
  if (usesToasts()) return 'ready';
  if (typeof window === 'undefined') return 'unsupported';
  if (window.isSecureContext === false) return 'insecure';
  // Browsers on Android have the interface but refuse to show an alert through it.
  if (!('Notification' in window) || /Android/i.test(navigator.userAgent)) return 'unsupported';
  if (Notification.permission === 'granted') return 'ready';
  return Notification.permission === 'denied' ? 'blocked' : 'ask';
}

/** Why the last alert was not shown, for Settings; null when it was or none was tried. */
export const alertHealth = $state<{ problem: string | null }>({ problem: null });

/** Get permission: the browser, or the system's webview, asks the person. */
export async function allowAlerts(): Promise<AlertAccess> {
  try {
    alertHealth.problem = null;
    if (alertAccess() !== 'ready') await Notification.requestPermission();
  } catch (err) {
    alertHealth.problem = err instanceof Error ? err.message : String(err);
  }
  return alertAccess();
}

/**
 * The Linux webview forgets the permission when Iris closes, and grants it without a question
 * (`lib.rs`). Ask with the first click or key of each start, as a page may only ask then.
 */
export function keepAlertsAllowed(): void {
  if (!isTauriRuntime() || !/Linux/.test(navigator.userAgent) || alertAccess() !== 'ask') return;
  const stop = new AbortController();
  const ask = () => {
    stop.abort();
    void allowAlerts();
  };
  for (const type of ['pointerup', 'keyup']) {
    window.addEventListener(type, ask, { capture: true, signal: stop.signal });
  }
}

/**
 * Whether the person is in this window. The desktop app asks the system: the page of a window that
 * was opened behind others, or minimized, can go on saying that it has the focus.
 */
export async function windowInFront(): Promise<boolean> {
  try {
    if (isTauriRuntime()) return await getCurrentWindow().isFocused();
  } catch {
    // The page's own answer is the next best.
  }
  return document.hasFocus();
}

export interface AlertRequest {
  title: string;
  body: string;
  /** Alerts with the same tag replace each other. */
  tag: string;
  /** The chat it is about is in front of the user: no alert. Asked again after a permission prompt. */
  inFront?: () => Promise<boolean>;
  onOpen?: () => void;
  /** The same chat for a Windows notification, which can outlive this page. */
  chat?: { agentId: string; sessionId: string };
  /** It is about a request that `withdrawWaitingAlerts` takes back once it is settled. */
  waiting?: boolean;
}

function chatLink(chat: AlertRequest['chat']): string {
  if (!chat) return 'iris://open';
  return `iris://session/${encodeURIComponent(chat.sessionId)}?agent=${encodeURIComponent(chat.agentId)}`;
}

/** Take back the Windows notification of a settled request, or without a tag those of all. */
export async function withdrawWaitingAlerts(tag?: string): Promise<void> {
  if (usesToasts()) await invokeCommand('withdraw_toasts', { group: 'waiting', tag }).catch(() => {});
}

/** Show an alert, asking for permission the first time. What goes wrong is kept for Settings. */
export async function raiseAlert(request: AlertRequest): Promise<void> {
  const { title, body, tag, inFront, onOpen } = request;
  if (await inFront?.()) return;
  if (usesToasts()) {
    try {
      const group = request.waiting ? 'waiting' : 'other';
      await invokeCommand('show_toast', { title, body, tag, group, link: chatLink(request.chat) });
      alertHealth.problem = null;
    } catch (err) {
      alertHealth.problem = err instanceof Error ? err.message : String(err);
    }
    return;
  }
  const access = alertAccess();
  // In the desktop app a block is the webview's own doing, never the person's answer.
  if (access === 'ask' || (access === 'blocked' && isTauriRuntime())) {
    if ((await allowAlerts()) !== 'ready' || (await inFront?.())) return;
  } else if (access !== 'ready') {
    return;
  }
  try {
    const alert = new Notification(title, { body, tag });
    alert.onshow = () => (alertHealth.problem = null);
    alert.onerror = () => (alertHealth.problem = 'The system refused to show it.');
    alert.onclick = () => {
      alert.close();
      window.focus();
      // The page cannot bring back its own window when it is minimized or in the tray.
      if (isTauriRuntime()) void invokeCommand('show_main_window').catch(() => {});
      onOpen?.();
    };
  } catch (err) {
    alertHealth.problem = err instanceof Error ? err.message : String(err);
  }
}

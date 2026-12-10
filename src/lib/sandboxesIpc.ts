/**
 * IPC for browser sandboxes (the Browser tab of the right rail and Settings → Sandboxes).
 *
 * Every change is saved by Rust at once and answered with the new list. The connection test,
 * the address check and opening a sandbox outside the rail all happen in Rust, which reads
 * the address from the saved config.
 */
import {
  hasBackendRuntime,
  invokeCommand,
  isTauriRuntime,
  listenEvent,
  type TransportUnlistenFn,
} from './transport';
import { safeSandboxUrl, type SandboxConfig, type SandboxInput, type SandboxProbeResult } from './sandboxes';

const NEEDS_APP = 'Sandboxes need the Iris app or its web server to be running.';

/** The web transport delivers a command error as its JSON text; the app as an object. */
function readCommandError(err: unknown): unknown {
  if (typeof err !== 'string') return err;
  try {
    const parsed: unknown = JSON.parse(err);
    return parsed && typeof parsed === 'object' ? parsed : err;
  } catch {
    return err;
  }
}

function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!hasBackendRuntime()) return Promise.reject({ message: NEEDS_APP, fields: [] });
  return invokeCommand<T>(command, args).catch((err: unknown) => {
    throw readCommandError(err);
  });
}

export function listSandboxes(): Promise<SandboxConfig[]> {
  if (!hasBackendRuntime()) return Promise.resolve([]);
  return call('sandboxes_list');
}

export function createSandbox(input: SandboxInput): Promise<SandboxConfig[]> {
  return call('sandboxes_create', { input });
}

export function updateSandbox(sandboxId: string, input: SandboxInput): Promise<SandboxConfig[]> {
  return call('sandboxes_update', { sandboxId, input });
}

export function renameSandbox(sandboxId: string, name: string): Promise<SandboxConfig[]> {
  return call('sandboxes_rename', { sandboxId, name });
}

export function removeSandbox(sandboxId: string): Promise<SandboxConfig[]> {
  return call('sandboxes_remove', { sandboxId });
}

/** The address this interface is loaded from; compared with a sandbox's frame-ancestors list. */
function embedderOrigin(): string | null {
  const origin = typeof window === 'undefined' ? '' : window.location?.origin;
  return origin && origin !== 'null' ? origin : null;
}

/** Test an address without saving anything: is it reachable, and may it be shown in a frame? */
export function testSandboxConnection(url: string): Promise<SandboxProbeResult> {
  return call('sandboxes_test_connection', { url, embedderOrigin: embedderOrigin() });
}

/**
 * Open a sandbox in a window of its own. The desktop app opens (or brings forward) one
 * window per sandbox; in a browser it is a new browser window.
 */
export async function openSandboxWindow(sandbox: SandboxConfig): Promise<void> {
  if (isTauriRuntime()) return call('sandboxes_open_window', { sandboxId: sandbox.id });
  openInBrowserWindow(sandbox, 'popup,width=1280,height=800,noopener,noreferrer');
}

/** Open a sandbox in the system browser (a new tab when Iris itself runs in a browser). */
export async function openSandboxExternally(sandbox: SandboxConfig): Promise<void> {
  if (isTauriRuntime()) return call('sandboxes_open_external', { sandboxId: sandbox.id });
  openInBrowserWindow(sandbox, 'noopener,noreferrer');
}

function openInBrowserWindow(sandbox: SandboxConfig, features: string): void {
  const url = safeSandboxUrl(sandbox.url);
  if (!url) throw { message: 'This sandbox has no valid http:// or https:// address.', fields: [] };
  window.open(url, '_blank', features);
}

/** Called with the complete new list after every sandbox change, from any part of the app. */
export async function listenSandboxesChanged(
  handler: (sandboxes: SandboxConfig[]) => void,
): Promise<TransportUnlistenFn> {
  if (!hasBackendRuntime()) return () => {};
  return listenEvent<SandboxConfig[]>('iris://sandboxes-changed', (event) => {
    if (Array.isArray(event.payload)) handler(event.payload);
  });
}

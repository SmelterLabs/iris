/**
 * Backend calls of the right rail's terminal. The shells run in the desktop app only, so
 * every call goes straight to Tauri; a browser client served by `iris-web` has no terminal.
 */
import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import { isTauriRuntime } from './transport';

export interface SpawnedTerminal {
  id: string;
  /** The folder the shell started in. */
  cwd: string;
  /** The program that was started. */
  shell: string;
  /** Whether the shell runs in a Windows ConPTY. */
  conpty: boolean;
}

export interface TerminalDataEvent {
  id: string;
  data: string;
}

export interface TerminalExitEvent {
  id: string;
  exitCode: number | null;
}

/** Whether this build of Iris can run a terminal at all. */
export function terminalAvailable(): boolean {
  return isTauriRuntime();
}

/** Start a shell. `cwd: null` starts it in the home folder; no `shell` means the default one. */
export function terminalSpawn(request: {
  cwd: string | null;
  cols: number;
  rows: number;
  shell?: string;
}): Promise<SpawnedTerminal> {
  return invoke<SpawnedTerminal>('terminal_spawn', { ...request });
}

export function terminalWrite(id: string, data: string): Promise<void> {
  return invoke<void>('terminal_write', { id, data });
}

export function terminalResize(id: string, cols: number, rows: number): Promise<void> {
  return invoke<void>('terminal_resize', { id, cols, rows });
}

export function terminalKill(id: string): Promise<void> {
  return invoke<void>('terminal_kill', { id });
}

export function onTerminalData(handler: (event: TerminalDataEvent) => void): Promise<UnlistenFn> {
  return listen<TerminalDataEvent>('iris://terminal-data', (event) => handler(event.payload));
}

export function onTerminalExit(handler: (event: TerminalExitEvent) => void): Promise<UnlistenFn> {
  return listen<TerminalExitEvent>('iris://terminal-exit', (event) => handler(event.payload));
}

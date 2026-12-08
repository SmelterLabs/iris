/**
 * The one account-switcher state in the app. The header pill and the "Accounts" settings
 * section both read and drive this object, so a status change, a selection, or a switch in
 * progress shows the same in both places.
 *
 * It polls only while a switch it started is running; otherwise it loads on request.
 */
import {
  buildSwitchRequest,
  currentSelection,
  hasSwitchChanges,
  switchProgress,
} from './accountSwitcher';
import {
  getAccountSwitcherStatus,
  getHostsHealth,
  runAccountSwitcherPreflight,
  startAccountSwitch,
} from './ipc';
import type { SwitcherPreflight, SwitcherStatus } from './types';

const SWITCH_POLL_MS = 2000;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class AccountSwitcherStore {
  status = $state<SwitcherStatus | null>(null);
  preflight = $state<SwitcherPreflight | null>(null);
  loadingStatus = $state(false);
  loadingPreflight = $state(false);
  /** A switch was requested and has not finished. */
  switching = $state(false);
  /** The switch itself finished; waiting for its gateway to answer again. */
  reconnecting = $state(false);
  error = $state<string | null>(null);
  notice = $state<string | null>(null);
  selectedCodex = $state('');
  selectedClaude = $state('');

  #pollTimer: ReturnType<typeof setInterval> | null = null;
  #reconnectHandlers = new Set<() => Promise<void> | void>();

  get busy(): boolean {
    return this.switching || this.reconnecting;
  }

  get hasChanges(): boolean {
    return hasSwitchChanges(this.status, { codex: this.selectedCodex, claude: this.selectedClaude });
  }

  /** Run `handler` after a completed switch, once the gateway is reachable again. */
  onReconnected(handler: () => Promise<void> | void): () => void {
    this.#reconnectHandlers.add(handler);
    return () => this.#reconnectHandlers.delete(handler);
  }

  /** Reload status. The selection follows the active accounts unless `keepSelection` is set. */
  async loadStatus(options: { keepSelection?: boolean } = {}): Promise<SwitcherStatus | null> {
    this.loadingStatus = true;
    try {
      const status = await getAccountSwitcherStatus();
      this.status = status;
      if (!options.keepSelection && !this.busy) this.resetSelection();
      return status;
    } catch (err) {
      this.error = messageOf(err);
      return null;
    } finally {
      this.loadingStatus = false;
    }
  }

  resetSelection(): void {
    const selection = currentSelection(this.status);
    this.selectedCodex = selection.codex;
    this.selectedClaude = selection.claude;
  }

  /** Status plus the switcher's own preflight check; used when a switching surface opens. */
  async refresh(): Promise<void> {
    if (this.busy) return;
    this.error = null;
    this.notice = null;
    const status = await this.loadStatus();
    this.preflight = null;
    if (!status?.configured) return;
    this.loadingPreflight = true;
    try {
      this.preflight = await runAccountSwitcherPreflight();
    } catch (err) {
      this.error = messageOf(err);
    } finally {
      this.loadingPreflight = false;
    }
  }

  async switchAccounts(): Promise<void> {
    if (!this.status?.configured || !this.hasChanges || this.busy) return;
    this.error = null;
    this.notice = null;
    this.switching = true;
    const request = buildSwitchRequest(this.status, {
      codex: this.selectedCodex,
      claude: this.selectedClaude,
    });
    try {
      const accepted = await startAccountSwitch(request);
      if (!accepted.accepted) throw new Error('Account switch was not accepted by the worker.');
      this.notice = 'Switch started. Iris stays open and reconnects when the gateway is back.';
      this.#startCompletionPoll();
    } catch (err) {
      this.error = messageOf(err);
      this.switching = false;
    }
  }

  #stopPolling(): void {
    if (this.#pollTimer) {
      clearInterval(this.#pollTimer);
      this.#pollTimer = null;
    }
  }

  #startCompletionPoll(): void {
    this.#stopPolling();
    const targetHostId = this.status?.hostId ?? null;
    let checking = false;
    this.#pollTimer = setInterval(async () => {
      if (checking) return;
      checking = true;
      try {
        const status = await getAccountSwitcherStatus();
        this.status = status;
        const health = await getHostsHealth();
        const progress = switchProgress(status, health, targetHostId);
        if (progress.phase === 'working') return;
        if (progress.phase === 'reconnecting') {
          this.reconnecting = true;
          this.notice = 'Accounts switched. Waiting for the gateway to come back online…';
          return;
        }
        this.#stopPolling();
        this.switching = false;
        this.reconnecting = false;
        this.resetSelection();
        if (progress.phase === 'complete') {
          this.notice = progress.message;
          for (const handler of this.#reconnectHandlers) {
            try {
              await handler();
            } catch {
              // A failed refresh is shown by the surface that owns it.
            }
          }
        } else {
          this.notice = null;
          this.error = progress.message;
        }
      } catch {
        // The gateway or the switcher is restarting; keep waiting.
      } finally {
        checking = false;
      }
    }, SWITCH_POLL_MS);
  }
}

export const accountSwitcher = new AccountSwitcherStore();

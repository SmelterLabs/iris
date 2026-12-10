import type { FavoriteModel } from '../../types';

/** What Settings → Agents knows about the fallback chain stored on one agent's gateway. */
export interface HostChainView {
  /**
   * `ready`: the chain was read. `absent`: the gateway has no bridge plugin, so it keeps
   * its own configuration. `unknown`: not read yet, or the host cannot be reached.
   */
  status: 'ready' | 'absent' | 'unknown';
  chain: FavoriteModel[];
  writable: boolean;
  /** A write is on its way. */
  pushing: boolean;
  /** Why the last write failed, when it did. */
  pushError: string | null;
  /** A write is waiting for the host to be reachable. */
  queued: boolean;
}

export const UNKNOWN_HOST_CHAIN: HostChainView = {
  status: 'unknown',
  chain: [],
  writable: false,
  pushing: false,
  pushError: null,
  queued: false,
};

/**
 * Shared reactive state for Hermes's native credential pools (via `iris-gateway-bridge`).
 * Loads on demand for the chosen agent — never polls in the background.
 */
import { replaceProviderInSnapshot } from './credentialPool';
import {
  getCredentialPool,
  renameCredentialLabel,
  resetCredentialPool,
  setCredentialPriority,
} from './ipc';
import type { CredentialPoolSnapshot } from './types';

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

class CredentialPoolStore {
  agentId = $state<string | null>(null);
  snapshot = $state<CredentialPoolSnapshot | null>(null);
  loading = $state(false);
  busyKey = $state<string | null>(null);
  error = $state<string | null>(null);
  notice = $state<string | null>(null);

  async load(agentId: string | null): Promise<CredentialPoolSnapshot | null> {
    this.agentId = agentId;
    this.error = null;
    if (!agentId) {
      this.snapshot = null;
      return null;
    }
    this.loading = true;
    try {
      const snap = await getCredentialPool(agentId);
      if (this.agentId !== agentId) return null;
      this.snapshot = snap;
      return snap;
    } catch (err) {
      if (this.agentId === agentId) {
        this.error = messageOf(err);
      }
      return null;
    } finally {
      if (this.agentId === agentId) {
        this.loading = false;
      }
    }
  }

  async makeActive(providerId: string, credentialId: string, label?: string): Promise<boolean> {
    const agentId = this.agentId;
    if (!agentId || this.busyKey) return false;
    this.busyKey = `${providerId}:${credentialId}:priority`;
    this.error = null;
    this.notice = null;
    try {
      const updated = await setCredentialPriority(agentId, providerId, credentialId, 0);
      this.snapshot = replaceProviderInSnapshot(this.snapshot, updated);
      this.notice = label
        ? `Switched ${updated.name} to ${label} (live, no gateway restart).`
        : `Updated ${updated.name} priority (live, no gateway restart).`;
      return true;
    } catch (err) {
      this.error = messageOf(err);
      return false;
    } finally {
      this.busyKey = null;
    }
  }

  async resetCooldown(providerId: string, credentialId?: string | null): Promise<boolean> {
    const agentId = this.agentId;
    if (!agentId || this.busyKey) return false;
    this.busyKey = `${providerId}:${credentialId ?? 'all'}:reset`;
    this.error = null;
    this.notice = null;
    try {
      const updated = await resetCredentialPool(agentId, providerId, credentialId ?? null);
      this.snapshot = replaceProviderInSnapshot(this.snapshot, updated);
      this.notice = `Cleared cooldown status for ${updated.name}.`;
      return true;
    } catch (err) {
      this.error = messageOf(err);
      return false;
    } finally {
      this.busyKey = null;
    }
  }

  async renameLabel(providerId: string, credentialId: string, label: string): Promise<boolean> {
    const agentId = this.agentId;
    const cleaned = label.trim();
    if (!agentId || !cleaned || this.busyKey) return false;
    this.busyKey = `${providerId}:${credentialId}:label`;
    this.error = null;
    this.notice = null;
    try {
      const updated = await renameCredentialLabel(agentId, providerId, credentialId, cleaned);
      this.snapshot = replaceProviderInSnapshot(this.snapshot, updated);
      this.notice = `Renamed account to ${cleaned}.`;
      return true;
    } catch (err) {
      this.error = messageOf(err);
      return false;
    } finally {
      this.busyKey = null;
    }
  }
}

export const credentialPool = new CredentialPoolStore();

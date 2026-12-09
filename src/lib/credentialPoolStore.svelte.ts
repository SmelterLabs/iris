/**
 * Shared reactive state for Hermes's native credential pools (via `iris-gateway-bridge`).
 * Loads on demand for the chosen agent — never polls in the background.
 */
import { findMatchingCredential, replaceProviderInSnapshot } from './credentialPool';
import {
  getCredentialPool,
  renameCredentialLabel,
  resetCredentialPool,
  setCredentialPriority,
} from './ipc';
import type { AgentConfig, CredentialPoolEntry, CredentialPoolSnapshot } from './types';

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

  async makeActiveAll(
    agents: AgentConfig[],
    providerId: string,
    target: CredentialPoolEntry,
    displayName: string,
  ): Promise<boolean> {
    if (agents.length === 0 || this.busyKey) return false;
    this.busyKey = `${providerId}:${target.id}:priority-all`;
    this.error = null;
    this.notice = null;
    try {
      let switched = 0;
      let skipped = 0;
      let failed = 0;
      await Promise.all(
        agents.map(async (agent) => {
          try {
            const snap =
              agent.id === this.agentId && this.snapshot
                ? this.snapshot
                : await getCredentialPool(agent.id);
            if (!snap.bridgeAvailable || !snap.available) {
              skipped += 1;
              return;
            }
            const prov = snap.providers.find((p) => p.id === providerId);
            const match = prov ? findMatchingCredential(prov, target) : null;
            if (!match || match.status === 'dead') {
              skipped += 1;
              return;
            }
            const updated = await setCredentialPriority(agent.id, providerId, match.id, 0);
            if (agent.id === this.agentId) {
              this.snapshot = replaceProviderInSnapshot(this.snapshot, updated);
            }
            switched += 1;
          } catch {
            failed += 1;
          }
        }),
      );
      if (switched === 0 && failed > 0) {
        this.error = `Could not switch ${displayName} on any agent (${failed} failed).`;
        return false;
      }
      const parts = [`Switched to ${displayName} on ${switched} of ${agents.length} agents`];
      if (skipped > 0) parts.push(`${skipped} without this account`);
      if (failed > 0) parts.push(`${failed} offline/failed`);
      this.notice = `${parts.join(' · ')} (live, no gateway restart).`;
      return switched > 0;
    } finally {
      this.busyKey = null;
    }
  }

  async resetCooldownAll(
    agents: AgentConfig[],
    providerId: string,
    target?: CredentialPoolEntry | null,
  ): Promise<boolean> {
    if (agents.length === 0 || this.busyKey) return false;
    this.busyKey = `${providerId}:${target?.id ?? 'all'}:reset-all`;
    this.error = null;
    this.notice = null;
    try {
      let cleared = 0;
      await Promise.all(
        agents.map(async (agent) => {
          try {
            const snap =
              agent.id === this.agentId && this.snapshot
                ? this.snapshot
                : await getCredentialPool(agent.id);
            if (!snap.bridgeAvailable || !snap.available) return;
            const prov = snap.providers.find((p) => p.id === providerId);
            if (!prov) return;
            const match = target ? findMatchingCredential(prov, target) : null;
            if (target && !match) return;
            const updated = await resetCredentialPool(agent.id, providerId, match?.id ?? null);
            if (agent.id === this.agentId) {
              this.snapshot = replaceProviderInSnapshot(this.snapshot, updated);
            }
            cleared += 1;
          } catch {
            // Skip offline/unavailable agents during bulk reset.
          }
        }),
      );
      this.notice = `Cleared cooldowns across ${cleared} of ${agents.length} agents.`;
      return cleared > 0;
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

import { describe, expect, it } from 'vitest';
import {
  findMatchingCredential,
  formatCooldownDuration,
  hasPoolWarnings,
  partitionPoolProviders,
  poolPillSummary,
  replaceProviderInSnapshot,
} from './credentialPool';
import type { CredentialPoolProvider, CredentialPoolSnapshot } from './types';

function makeProvider(
  id: string,
  name: string,
  count: number,
  exhausted = false,
): CredentialPoolProvider {
  return {
    id,
    name,
    strategy: 'fill_first',
    activeId: `${id}-1`,
    credentials: Array.from({ length: count }, (_, i) => ({
      id: `${id}-${i + 1}`,
      label: i === 0 ? 'Primary' : `Backup ${i}`,
      email: i === 0 ? 'user@example.com' : null,
      authType: 'oauth',
      priority: i,
      source: 'device_code',
      active: i === 0,
      status: exhausted && i === 1 ? 'exhausted' : 'ok',
      statusText: exhausted && i === 1 ? 'rate-limited (429)' : null,
      modelCooldowns: [],
    })),
  };
}

describe('credentialPool helpers', () => {
  it('formats cooldown durations concisely', () => {
    expect(formatCooldownDuration(45)).toBe('45s');
    expect(formatCooldownDuration(125)).toBe('2m 5s');
    expect(formatCooldownDuration(3600)).toBe('1h');
    expect(formatCooldownDuration(90060)).toBe('1d 1h');
  });

  it('partitions multi-account and single-account pools and builds pill summary', () => {
    const snap: CredentialPoolSnapshot = {
      bridgeAvailable: true,
      available: true,
      providers: [
        makeProvider('openai-codex', 'OpenAI Codex', 2, true),
        makeProvider('nous', 'Nous Portal', 1, false),
      ],
    };
    const { multiAccount, singleAccount } = partitionPoolProviders(snap.providers);
    expect(multiAccount.map((p) => p.id)).toEqual(['openai-codex']);
    expect(singleAccount.map((p) => p.id)).toEqual(['nous']);
    // Only backup #2 is exhausted while active #1 is healthy, so the pill stays normal.
    expect(hasPoolWarnings(snap)).toBe(false);
    expect(poolPillSummary(snap)).toEqual([{ provider: 'Codex', label: 'user@example.com' }]);
  });

  it('replaces a single provider row immutably', () => {
    const snap: CredentialPoolSnapshot = {
      bridgeAvailable: true,
      available: true,
      providers: [makeProvider('alpha', 'Alpha', 2)],
    };
    const updated = { ...makeProvider('alpha', 'Alpha', 2), activeId: 'alpha-2' };
    const next = replaceProviderInSnapshot(snap, updated);
    expect(next?.providers[0].activeId).toBe('alpha-2');
    expect(snap.providers[0].activeId).toBe('alpha-1');
  });

  it('matches credentials across profiles by email or label', () => {
    const otherProfile = makeProvider('openai-codex', 'OpenAI Codex', 2);
    otherProfile.credentials[0].id = 'other-id-1';
    const match = findMatchingCredential(otherProfile, {
      id: 'different-id',
      label: 'personal-old',
      email: 'USER@EXAMPLE.COM',
    });
    expect(match?.id).toBe('other-id-1');
  });
});

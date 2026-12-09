import type { CredentialPoolEntry, CredentialPoolProvider, CredentialPoolSnapshot } from './types';

/** Format a remaining cooldown duration as at most two units (e.g. "2h 15m", "45s"). */
export function formatCooldownDuration(seconds: number): string {
  const total = Math.max(0, Math.ceil(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  const parts: Array<[number, string]> = [
    [days, 'd'],
    [hours, 'h'],
    [minutes, 'm'],
    [secs, 's'],
  ];
  const first = parts.findIndex(([v], idx) => v > 0 || idx === parts.length - 1);
  return parts
    .slice(first, first + 2)
    .filter(([v], idx) => idx === 0 || v > 0)
    .map(([v, u]) => `${v}${u}`)
    .join(' ');
}

/** True when a credential has an exhausted/dead status or any active per-model cooldown. */
export function hasCredentialIssue(entry: CredentialPoolEntry): boolean {
  return entry.status !== 'ok' || entry.modelCooldowns.length > 0;
}

/** True when any pooled provider has a credential in cooldown, exhausted, or dead. */
export function hasPoolWarnings(snapshot: CredentialPoolSnapshot | null): boolean {
  if (!snapshot?.bridgeAvailable || !snapshot.available) return false;
  return snapshot.providers.some((p) => p.credentials.some(hasCredentialIssue));
}

/** Multi-account pools first (switchable), then single-account pools. */
export function partitionPoolProviders(providers: CredentialPoolProvider[]): {
  multiAccount: CredentialPoolProvider[];
  singleAccount: CredentialPoolProvider[];
} {
  const multiAccount: CredentialPoolProvider[] = [];
  const singleAccount: CredentialPoolProvider[] = [];
  for (const p of providers) {
    if (p.credentials.length > 1) multiAccount.push(p);
    else singleAccount.push(p);
  }
  return { multiAccount, singleAccount };
}

/** Human-readable account identifier: associated email when available, else label. */
export function credentialDisplayName(entry: CredentialPoolEntry): string {
  return entry.email?.trim() || entry.label;
}

/** Compact summary label for the header pill when showing native credential pools. */
export function poolPillSummary(snapshot: CredentialPoolSnapshot | null): Array<{
  provider: string;
  label: string;
}> {
  if (!snapshot?.bridgeAvailable || !snapshot.available) return [];
  const { multiAccount } = partitionPoolProviders(snapshot.providers);
  return multiAccount.slice(0, 2).map((p) => {
    const active = p.credentials.find((c) => c.active) ?? p.credentials[0];
    const shortName = p.name
      .replace(/\s*\([^)]*\)/g, '')
      .replace(/^OpenAI\s+/i, '')
      .trim();
    return {
      provider: shortName || p.id,
      label: active ? credentialDisplayName(active) : '—',
    };
  });
}

/** Replace one provider row inside a snapshot immutably. */
export function replaceProviderInSnapshot(
  snapshot: CredentialPoolSnapshot | null,
  updated: CredentialPoolProvider,
): CredentialPoolSnapshot | null {
  if (!snapshot) return snapshot;
  const idx = snapshot.providers.findIndex((p) => p.id === updated.id);
  const providers =
    idx >= 0
      ? snapshot.providers.map((p, i) => (i === idx ? updated : p))
      : [...snapshot.providers, updated];
  return { ...snapshot, providers };
}

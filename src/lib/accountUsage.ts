/** How much of each subscription is used: what the status bar strip and Settings → Status show. */
import { hasBrandIcon, type IconId } from './labIcons';
import type { AccountUsage, ProviderUsage, UsageWindow } from './types';

/** An earlier reading is still shown this long when Hermes has no current one, with its time. */
export const EARLIER_READING_MAX_AGE_MS = 6 * 60 * 60 * 1000;
const WARN_PERCENT = 80;
const DANGER_PERCENT = 95;

export interface AccountReading extends AccountUsage {
  readAtMs: number;
  /** The figures are from an earlier reading. */
  earlier: boolean;
}

export interface ProviderReading extends Omit<ProviderUsage, 'accounts'> {
  accounts: AccountReading[];
}

export interface ProviderUsageSummary {
  provider: string;
  name: string;
  icon: IconId;
  /** 0..100 of the limit closest to being reached, or null when the account has no figure. */
  percent: number | null;
  /** Shown instead of a percentage. */
  statusLabel?: string | null;
  tone?: UsageTone;
  tooltip: string;
  /** Every account, in the order Hermes tries them. */
  accounts: AccountReading[];
  /** The id of the account the figure is for. */
  inUseId: string;
}

export type UsageTone = 'normal' | 'warn' | 'danger';

/** Map a provider slug to its bundled SVG icon id in `src/assets/lab-icons/`. */
export function providerUsageIcon(provider: string): IconId {
  const slug = provider.trim().toLowerCase();
  if (slug.includes('anthropic') || slug.includes('claude')) return 'claude';
  if (slug.includes('google') || slug.includes('gemini')) return 'gemini';
  if (slug.includes('openai') || slug.includes('codex')) return 'openai';
  if (slug.startsWith('xai') || slug.includes('grok')) return 'grok';
  if (slug.startsWith('meta') || slug.includes('muse')) return 'meta';
  if (slug.includes('antigravity')) return 'antigravity';
  if (slug.includes('openrouter')) return 'openrouter';
  if (slug.includes('deepseek')) return 'deepseek';
  if (slug.includes('mistral')) return 'mistral';
  if (slug.includes('groq')) return 'groq';
  return hasBrandIcon(slug) ? slug : 'generic';
}

function currentWindows(windows: readonly UsageWindow[], nowMs: number): UsageWindow[] {
  // After its reset, a window's figure describes a period that is over.
  return windows.filter((w) => !w.resetsAt || !(Date.parse(w.resetsAt) <= nowMs));
}

function readAccount(
  account: AccountUsage,
  before: AccountReading | undefined,
  nowMs: number,
): AccountReading {
  const windows = currentWindows(account.windows, nowMs);
  if (windows.length > 0) {
    const asOf = account.asOf ? Date.parse(account.asOf) : NaN;
    const earlier = Number.isFinite(asOf);
    return { ...account, windows, readAtMs: earlier ? asOf : nowMs, earlier };
  }
  const kept =
    before && nowMs - before.readAtMs <= EARLIER_READING_MAX_AGE_MS
      ? currentWindows(before.windows, nowMs)
      : [];
  return {
    ...account,
    windows: kept,
    readAtMs: kept.length > 0 ? before!.readAtMs : nowMs,
    earlier: kept.length > 0,
  };
}

/**
 * The gateway's answer, with the earlier figures of an account it has no current ones for. Some
 * providers report their limits only with a reply, so between replies there is nothing current.
 */
export function readAccountUsage(
  usage: readonly ProviderUsage[],
  before: readonly ProviderReading[],
  nowMs: number,
): ProviderReading[] {
  return usage.map((provider) => {
    const known = before.find((p) => p.provider === provider.provider)?.accounts ?? [];
    return {
      ...provider,
      accounts: provider.accounts.map((account) =>
        readAccount(account, known.find((a) => a.id === account.id), nowMs),
      ),
    };
  });
}

/** The account Hermes uses next: the first in its order that is not at a limit or signed out. */
function accountInUse(provider: ProviderReading): AccountReading | undefined {
  return (
    provider.accounts.find((a) => a.state !== 'limited' && a.state !== 'unavailable') ??
    provider.accounts.find((a) => a.state === 'limited')
  );
}

/** True when an account in use has no current figure, which Hermes may be fetching right now. */
export function awaitsReading(readings: readonly ProviderReading[]): boolean {
  return readings.some((provider) => {
    const account = accountInUse(provider);
    return account?.state === 'unknown';
  });
}

export function formatUsageTime(value: string | number): string {
  return new Date(value).toLocaleString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/** The nearest whole percent, except that 100 is only said of a limit that is reached. */
export function wholePercent(value: number): number {
  return value < 100 - 1e-6 ? Math.min(99, Math.round(value)) : Math.round(value);
}

/** By the exact figure, not the rounded one, so that no warning comes early. */
export function usageTone(percent: number): UsageTone {
  if (percent >= DANGER_PERCENT) return 'danger';
  return percent >= WARN_PERCENT ? 'warn' : 'normal';
}

function accountLines(account: AccountReading): string[] {
  const lines = account.windows.map(
    (w) =>
      `${w.label}: ${wholePercent(w.usedPercent)}% used${w.resetsAt ? `, resets ${formatUsageTime(w.resetsAt)}` : ''}`,
  );
  if (account.state === 'limited') {
    lines.unshift(`Limit reached${account.resetsAt ? `, resets ${formatUsageTime(account.resetsAt)}` : ''}`);
  }
  if (account.earlier) lines.push(`As of ${formatUsageTime(account.readAtMs)}`);
  return lines;
}

/** One entry per provider of which any account has a figure or is at its limit. */
export function summarizeAccountUsage(readings: readonly ProviderReading[]): ProviderUsageSummary[] {
  return readings.flatMap((provider): ProviderUsageSummary[] => {
    const account = accountInUse(provider);
    if (!account) return [];
    const limited = account.state === 'limited';
    const shares = account.windows.filter((w) => w.scope !== 'model').map((w) => w.usedPercent);
    if (!limited && !provider.accounts.some((a) => a.windows.length > 0)) return [];
    const share = limited || shares.length === 0 ? null : Math.max(...shares);
    const lines = [provider.name];
    if (provider.accounts.length === 1) {
      lines.push(...accountLines(account));
    } else {
      for (const each of provider.accounts) {
        const figures = accountLines(each);
        if (figures.length === 0) continue;
        lines.push(`${each.label || 'Account'}${each === account ? ' (in use)' : ''}`);
        lines.push(...figures.map((line) => `  ${line}`));
      }
    }
    return [
      {
        provider: provider.provider,
        name: provider.name,
        icon: providerUsageIcon(provider.provider),
        percent: share === null ? null : wholePercent(share),
        statusLabel: limited ? 'limit reached' : null,
        tone: limited ? 'danger' : usageTone(share ?? 0),
        tooltip: lines.join('\n'),
        accounts: provider.accounts,
        inUseId: account.id,
      },
    ];
  });
}

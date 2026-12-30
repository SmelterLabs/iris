import { describe, expect, it } from 'vitest';
import {
  awaitsReading,
  EARLIER_READING_MAX_AGE_MS,
  providerUsageIcon,
  readAccountUsage,
  summarizeAccountUsage,
  wholePercent,
} from './accountUsage';
import type { AccountUsage, ProviderUsage, UsageWindow } from './types';

const NOW = Date.parse('2030-01-01T12:00:00Z');
const HOUR = 3_600_000;

function window(usedPercent: number, overrides: Partial<UsageWindow> = {}): UsageWindow {
  return { label: 'Weekly', usedPercent, resetsAt: new Date(NOW + 48 * HOUR).toISOString(), scope: 'account', ...overrides };
}
function account(overrides: Partial<AccountUsage> = {}): AccountUsage {
  return { id: '', label: '', state: 'ready', resetsAt: null, asOf: null, windows: [], ...overrides };
}
function provider(...accounts: AccountUsage[]): ProviderUsage {
  return { provider: 'anthropic', name: 'Anthropic', accounts };
}
const summary = (...accounts: AccountUsage[]) =>
  summarizeAccountUsage(readAccountUsage([provider(...accounts)], [], NOW));

describe('account usage', () => {
  it('shows the account limit closest to being reached, with every limit in the tooltip', () => {
    const [item] = summary(
      account({
        windows: [
          window(2.1, { label: '5 hours' }),
          window(55.00000000000001),
          window(90, { label: 'One model', scope: 'model' }),
        ],
      }),
    );
    expect(item).toMatchObject({ provider: 'anthropic', icon: 'claude', percent: 55, tone: 'normal' });
    expect(item.tooltip).toMatch(/^Anthropic\n5 hours: 2% used, resets .+\nWeekly: 55% used, resets .+\nOne model: 90% used/);
  });

  it('turns amber and red near the limit and says 100 only when it is reached', () => {
    const at = (percent: number) => summary(account({ windows: [window(percent)] }))[0];
    expect([at(79.9).tone, at(80).tone, at(95).tone]).toEqual(['normal', 'warn', 'danger']);
    expect([at(0).percent, at(99.9).percent, at(100).percent]).toEqual([0, 99, 100]);
  });

  it('rounds to the nearest percent, but to 100 only when the limit is reached', () => {
    expect([0.4, 22.4, 22.6, 99.4, 99.9, 100, 104.6].map(wholePercent)).toEqual([0, 22, 23, 99, 99, 100, 105]);
    // A share of 1 that lost a little in the arithmetic is a limit that is reached.
    expect(wholePercent(99.99999999)).toBe(100);
  });

  it('reads the account Hermes uses next and names it', () => {
    const [item] = summary(
      account({ id: 'a', label: 'Main', state: 'limited', resetsAt: new Date(NOW + HOUR).toISOString() }),
      account({ id: 'b', label: 'Spare', windows: [window(12)] }),
    );
    expect(item).toMatchObject({ percent: 12, statusLabel: null });
    expect(item.tooltip).toMatch(/Main\n  Limit reached, resets .+\nSpare \(in use\)\n  Weekly: 12% used/);
  });

  it('says when every account is at its limit, and nothing where nothing is known', () => {
    expect(summary(account({ state: 'limited' }))[0]).toMatchObject({
      percent: null, statusLabel: 'limit reached', tone: 'danger',
    });
    expect(summary(account({ state: 'unknown' }))).toEqual([]);
    expect(summary(account({ state: 'unavailable' }))).toEqual([]);
    // Another account's figure is not shown as if it were the one in use, but it can be opened.
    const [item] = summary(account({ id: 'a', state: 'unknown' }), account({ id: 'b', windows: [window(40)] }));
    expect(item).toMatchObject({ percent: null, statusLabel: null, tone: 'normal', inUseId: 'a' });
    expect(item.accounts.map((a) => a.windows.length)).toEqual([0, 1]);
  });

  it('keeps an earlier figure with its time until it resets or is too old', () => {
    const first = readAccountUsage([provider(account({ windows: [window(55)] }))], [], NOW);
    const silent = [provider(account({ state: 'unknown' }))];
    const later = readAccountUsage(silent, first, NOW + HOUR);
    expect(awaitsReading(first)).toBe(false);
    expect(awaitsReading(later)).toBe(true);
    expect(summarizeAccountUsage(later)[0].percent).toBe(55);
    expect(summarizeAccountUsage(later)[0].tooltip).toContain('As of ');
    // Reading again does not make it look newer.
    const age = NOW + EARLIER_READING_MAX_AGE_MS + 1;
    expect(summarizeAccountUsage(readAccountUsage(silent, later, age))).toEqual([]);

    const brief = readAccountUsage(
      [provider(account({ windows: [window(55, { resetsAt: new Date(NOW + HOUR).toISOString() })] }))], [], NOW,
    );
    expect(summarizeAccountUsage(readAccountUsage(silent, brief, NOW + 2 * HOUR))).toEqual([]);
  });

  it('maps provider slugs to bundled lab icons', () => {
    expect(providerUsageIcon('anthropic')).toBe('claude');
    expect(providerUsageIcon('google')).toBe('gemini');
    expect(providerUsageIcon('openai')).toBe('openai');
    expect(providerUsageIcon('xai')).toBe('grok');
    expect(providerUsageIcon('xai-oauth')).toBe('grok');
    expect(providerUsageIcon('muse')).toBe('meta');
    expect(providerUsageIcon('unknown-provider')).toBe('generic');
  });
});

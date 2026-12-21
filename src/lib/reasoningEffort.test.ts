import { describe, expect, it } from 'vitest';
import {
  DEFAULT_REASONING_EFFORT,
  EFFORT_LADDER,
  effortInEffect,
  effortLevelsFor,
  effortText,
  parseReasoningEffort,
  resolveReasoningEffort,
  type ReasoningEffort,
} from './reasoningEffort';

describe('reasoning effort levels', () => {
  it('orders every level from off to the strongest', () => {
    expect(EFFORT_LADDER).toEqual(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
    expect(EFFORT_LADDER.map((level) => effortText(level).label)).toEqual([
      'Off',
      'Min',
      'Low',
      'Med',
      'High',
      'XHigh',
      'Max',
    ]);
    expect(effortText('xhigh').name).toBe('Extra high');
  });

  it('defaults to medium', () => {
    expect(DEFAULT_REASONING_EFFORT).toBe('medium');
  });

  it('reads a value without a level as medium', () => {
    for (const value of [undefined, null, '', '   ', 'default', 'extreme', 3, {}]) {
      expect(parseReasoningEffort(value)).toBeUndefined();
      expect(resolveReasoningEffort(value)).toBe('medium');
    }
  });

  it('keeps every value that names a level', () => {
    for (const level of EFFORT_LADDER) expect(resolveReasoningEffort(level)).toBe(level);
    expect(resolveReasoningEffort(' XHigh ')).toBe('xhigh');
  });
});

describe('levels of a model', () => {
  const levels = (model: string, capabilities?: unknown) =>
    effortLevelsFor(model, capabilities).levels.join(' ');

  // One row per family rule: the model id as a gateway lists it, and the levels it offers.
  it.each<[string, string]>([
    ['claude-fable-5-2[1m]', 'low medium high xhigh max'],
    ['anthropic/claude-fable-5.2', 'low medium high xhigh max'],
    ['claude-mythos-5-2', 'low medium high xhigh max'],
    ['claude-opus-5-6[1m]', 'low medium high xhigh max'],
    ['claude-sonnet-5.6', 'low medium high xhigh max'],
    ['claude-opus-5-5', 'low medium high xhigh max'],
    ['claude-sonnet-5.5', 'low medium high xhigh max'],
    ['claude-haiku-5-5[1m]', 'none low medium high xhigh max'],
    ['claude-opus-5', 'none low medium high xhigh max'],
    ['claude-opus-4-8', 'none low medium high xhigh max'],
    ['claude-opus-4-6', 'none low medium high max'],
    ['us.anthropic.claude-sonnet-4-6-v1:0', 'none low medium high max'],
    ['claude-sonnet-4-5', 'none low medium high xhigh'],
    ['claude-haiku-4-5-20251001', 'none low medium high xhigh'],
    ['claude-opus-4-20250514', 'none low medium high xhigh'],
    ['claude-3-7-sonnet', 'none low medium high xhigh'],

    ['gpt-6-astra-900k', 'low medium high xhigh max'],
    ['gpt-6.2-sol', 'low medium high xhigh max'],
    ['openai/gpt-6.2-astra', 'low medium high xhigh max'],
    ['gpt-6.1-sol-900k', 'low medium high xhigh max'],
    ['gpt-6-sol', 'none low medium high xhigh max'],
    ['gpt-6-luna-900k', 'none low medium high xhigh max'],
    ['gpt-5.6-luna', 'none low medium high xhigh max'],
    ['gpt-6.3-astra-900k', 'none low medium high xhigh'],
    ['gpt-6.1-terra', 'none low medium high xhigh'],
    ['gpt-5.5', 'none low medium high xhigh'],
    ['gpt-5.4-mini', 'none low medium high xhigh'],
    ['gpt-5', 'none low medium high xhigh'],
    ['o4-mini', 'none low medium high xhigh'],
    // A generation the table has not seen is not capped.
    ['gpt-7-nova', 'none low medium high xhigh max'],
    ['gpt-6.4-sol', 'none low medium high xhigh max'],
    ['gpt-5.8', 'none low medium high xhigh max'],

    ['gemini-4-neon', 'low medium high xhigh'],
    ['gemini-4-hydrogen', 'low medium high xhigh'],
    ['gemini-4-argon', 'low medium high'],
    ['gemini-4-carbon', 'low medium high'],
    ['gemini-4-xenon', 'low medium high xhigh'],
    ['google/gemini-3.1-pro-preview', 'low high'],
    ['gemini-3.6-flash', 'low medium high'],
    ['gemini-2.5-flash', 'none medium'],

    ['grok-4.6', 'low medium high xhigh'],
    ['grok-4.6-fast', 'low medium high xhigh'],
    ['x-ai/grok-4.7', 'low medium high'],
    ['grok-4.20-0309-reasoning', 'low medium high'],
    ['grok-composer-2.5-fast', 'low medium high'],
    ['grok-4', 'low medium high'],
    ['grok-4-fast', 'low medium high'],

    ['deepseek-v4-pro', 'none low medium high max'],
    ['deepseek/deepseek-flash', 'none low medium high max'],

    ['glm-5.3-flash', 'low medium high max'],
    ['glm-5.2', 'none high max'],
    ['glm-4.7', 'none medium'],
    ['glm-5.1', 'none medium'],
    ['glm-5v-turbo', 'none medium'],
    ['glm-5-turbo', 'none medium'],

    ['k3-256k', 'none low high max'],
    ['kimi-k3-cot', 'none low high max'],
    ['kimi-k2.6', 'none low medium high'],

    ['muse-wonder-1.0', 'minimal low medium high xhigh'],
  ])('%s offers %s', (model, expected) => {
    expect(effortLevelsFor(model)).toEqual({ levels: expected.split(' '), source: 'family' });
  });

  it('gives a model nothing is known about the full range, so it is never capped', () => {
    expect(effortLevelsFor('alpha-large')).toEqual({
      levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
      source: 'generic',
    });
    expect(effortLevelsFor('provider-beta/beta-one:free').source).toBe('generic');
    // A newer member of a known family that no rule names is treated the same way.
    for (const model of ['grok-5', 'grok-4.8', 'glm-5.4', 'glm-6', 'kimi-k4', 'gemini-5-pro']) {
      expect(effortLevelsFor(model)).toEqual({
        levels: ['none', 'low', 'medium', 'high', 'xhigh', 'max'],
        source: 'generic',
      });
    }
  });

  it('lets the gateway decide first', () => {
    expect(effortLevelsFor('claude-fable-5-2', { reasoning: false })).toEqual({
      levels: [],
      source: 'gateway',
    });
    // The gateway's own list is used as given, in ladder order, without unknown words.
    expect(
      effortLevelsFor('alpha-large', { reasoning_efforts: ['xhigh', 'none', 'low', 'ultra', 7, 'high'] }),
    ).toEqual({ levels: ['none', 'low', 'high', 'xhigh'], source: 'gateway' });
    // A list that names no level decides nothing.
    expect(levels('gemini-4-argon', { reasoning_efforts: ['ultra'] })).toBe('low medium high');
    expect(levels('gemini-4-argon', { reasoning: true, reasoning_efforts: [] })).toBe('low medium high');
  });

  it('adds or removes Off when the gateway says whether reasoning can be turned off', () => {
    expect(levels('claude-opus-5', { can_disable_reasoning: false })).toBe('low medium high xhigh max');
    expect(levels('gemini-4-argon', { can_disable_reasoning: true })).toBe('none low medium high');
    expect(levels('alpha-large', { can_disable_reasoning: false })).toBe('low medium high xhigh max');
    // Never for the gateway's own list.
    expect(levels('alpha-large', { reasoning_efforts: ['low', 'high'], can_disable_reasoning: true })).toBe(
      'low high',
    );
  });

  it('ignores an entry that is not an object', () => {
    for (const capabilities of [undefined, null, 'yes', 3, ['low']]) {
      expect(levels('gemini-4-argon', capabilities)).toBe('low medium high');
    }
  });
});

describe('the level in effect for a model', () => {
  const claude: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

  it('keeps a level the model offers', () => {
    for (const level of claude) expect(effortInEffect(claude, level)).toBe(level);
    expect(effortInEffect(['none', 'low', 'high'], 'none')).toBe('none');
  });

  it('falls to the nearest weaker level, never to a stronger one', () => {
    expect(effortInEffect(['low', 'medium', 'high'], 'max')).toBe('high');
    expect(effortInEffect(['low', 'medium', 'high'], 'xhigh')).toBe('high');
    expect(effortInEffect(['none', 'low', 'high', 'max'], 'medium')).toBe('low');
    expect(effortInEffect(['none', 'low', 'medium', 'high', 'max'], 'xhigh')).toBe('high');
  });

  it('uses the weakest level when nothing weaker exists', () => {
    expect(effortInEffect(['none', 'high', 'max'], 'medium')).toBe('high');
    expect(effortInEffect(claude, 'minimal')).toBe('low');
  });

  it('never turns reasoning off unless Off was asked for and exists', () => {
    expect(effortInEffect(['none', 'high', 'max'], 'low')).toBe('high');
    expect(effortInEffect(claude, 'none')).toBe('low');
  });

  it('reads a missing level as medium', () => {
    expect(effortInEffect(claude, null)).toBe('medium');
    expect(effortInEffect(['low', 'high'], undefined)).toBe('low');
  });

  it('has no level for a model without levels', () => {
    expect(effortInEffect([], 'high')).toBeNull();
  });
});

describe('how a level reads', () => {
  it('reads On for a model that only switches reasoning on or off', () => {
    expect(effortText('medium', ['none', 'medium'])).toEqual({ label: 'On', name: 'On' });
    expect(effortText('none', ['none', 'medium']).label).toBe('Off');
    expect(effortText('medium', ['none', 'low', 'medium']).label).toBe('Med');
  });
});

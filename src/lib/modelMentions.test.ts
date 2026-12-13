import { describe, expect, it } from 'vitest';
import {
  extractModelMentions,
  filterModelMentionCandidates,
  formatModelMention,
  hasIrisModelsBackend,
  mentionScopeAt,
  removeModelMention,
  splitModelMentions,
  type SentTextSegment,
} from './modelMentions';
import type { DelegationRoutingResponse, ModelOptionsResponse } from './types';

const OPTIONS: ModelOptionsResponse = {
  provider: 'provider-alpha',
  model: 'model-opus',
  providers: [
    {
      slug: 'provider-alpha',
      name: 'Alpha Cloud',
      isCurrent: true,
      isUserDefined: false,
      authenticated: true,
      models: ['model-opus', 'model-sonnet'],
      featuredModels: [],
    },
    {
      slug: 'provider-beta',
      name: 'Beta AI',
      isCurrent: false,
      isUserDefined: false,
      authenticated: true,
      models: ['gpt-5.4'],
      featuredModels: [],
    },
    {
      slug: 'provider-offline',
      name: 'Offline',
      isCurrent: false,
      isUserDefined: false,
      authenticated: false,
      models: ['hidden-model'],
      featuredModels: [],
    },
  ],
};

describe('modelMentions', () => {
  it('formats and extracts @model mentions without duplicates', () => {
    expect(formatModelMention('provider-alpha', 'model-opus')).toBe(
      '@model:provider-alpha/model-opus',
    );
    expect(formatModelMention('provider-alpha', 'provider-alpha/model-opus')).toBe(
      '@model:provider-alpha/model-opus',
    );
    const text =
      'Ask @model:provider-alpha/model-opus and @model:provider-beta/gpt-5.4, then @model:provider-alpha/model-opus again.';
    expect(extractModelMentions(text)).toEqual([
      {
        token: '@model:provider-alpha/model-opus',
        target: 'provider-alpha/model-opus',
        provider: 'provider-alpha',
        model: 'model-opus',
      },
      {
        token: '@model:provider-beta/gpt-5.4',
        target: 'provider-beta/gpt-5.4',
        provider: 'provider-beta',
        model: 'gpt-5.4',
      },
    ]);
  });

  it('removes a single @model mention cleanly', () => {
    const next = removeModelMention(
      'Compare @model:provider-alpha/model-opus and @model:provider-beta/gpt-5.4',
      '@model:provider-alpha/model-opus',
    );
    expect(next).toBe('Compare and @model:provider-beta/gpt-5.4');
  });

  it('filters only authenticated models and surfaces model_map routes when active', () => {
    const all = filterModelMentionCandidates(OPTIONS, '');
    expect(all.map((c) => c.model)).not.toContain('hidden-model');

    const gpt = filterModelMentionCandidates(OPTIONS, 'gpt');
    expect(gpt[0]?.token).toBe('@model:provider-beta/gpt-5.4');

    const routing: DelegationRoutingResponse = {
      supported: true,
      configured: 'model_map',
      blockedReason: null,
      backends: [{ name: 'iris_models', available: true, description: 'Per-task routing' }],
      modelMapOptions: [
        {
          name: 'fast',
          model: 'model-sonnet',
          provider: 'provider-alpha',
          description: 'Quick checks',
        },
      ],
    };
    const fast = filterModelMentionCandidates(OPTIONS, 'fast', routing);
    expect(fast[0]?.token).toBe('@model:fast');
    expect(hasIrisModelsBackend(routing)).toBe(true);
  });

  it('detects mention scope at the caret', () => {
    expect(mentionScopeAt('check @model:op', 15)).toBe('model');
    expect(mentionScopeAt('check @file:src', 15)).toBe('file');
    expect(mentionScopeAt('check @op', 9)).toBe('any');
  });
});

describe('splitModelMentions', () => {
  const joined = (segments: SentTextSegment[]) => segments.map((s) => s.text).join('');
  const mentions = (text: string) =>
    splitModelMentions(text).flatMap((s) => (s.kind === 'mention' ? [s] : []));
  /** Text that must come back as it went in, with no mention found in it. */
  const expectPlain = (text: string) =>
    expect(splitModelMentions(text)).toEqual([{ kind: 'text', text }]);

  it('returns text without a token as one text segment, and nothing for no text', () => {
    expectPlain('Summarise the release notes.');
    expectPlain('  two\n\nparagraphs\t');
    expect(splitModelMentions('')).toEqual([]);
  });

  it('finds a single mention and keeps the text around it', () => {
    expect(splitModelMentions('Ask @model:anthropic/claude-opus-5-5 to review it')).toEqual([
      { kind: 'text', text: 'Ask ' },
      {
        kind: 'mention',
        text: '@model:anthropic/claude-opus-5-5',
        target: 'anthropic/claude-opus-5-5',
        provider: 'anthropic',
        model: 'claude-opus-5-5',
      },
      { kind: 'text', text: ' to review it' },
    ]);
  });

  it('accepts a token that is the whole text, unqualified or behind a router', () => {
    expect(splitModelMentions('@model:gpt-5.4')).toEqual([
      { kind: 'mention', text: '@model:gpt-5.4', target: 'gpt-5.4', provider: null, model: 'gpt-5.4' },
    ]);
    expect(mentions('@model:openrouter/google/gemini-3-pro')[0]).toMatchObject({
      target: 'openrouter/google/gemini-3-pro',
      provider: 'openrouter',
      model: 'google/gemini-3-pro',
    });
    // A provider that only serves its own models vouches for an id Iris does not recognise.
    expect(mentions('@model:anthropic/next-preview')).toHaveLength(1);
  });

  it('finds several mentions, repeated ones included', () => {
    const text = 'Have @model:claude-opus-5-5, @model:provider-beta/gpt-5.4 and @model:claude-opus-5-5 debate.';
    const segments = splitModelMentions(text);
    expect(segments.map((s) => s.kind)).toEqual(['text', 'mention', 'text', 'mention', 'text', 'mention', 'text']);
    expect(mentions(text).map((s) => s.target)).toEqual([
      'claude-opus-5-5',
      'provider-beta/gpt-5.4',
      'claude-opus-5-5',
    ]);
    expect(joined(segments)).toBe(text);
  });

  it('leaves sentence punctuation and brackets around a token as text', () => {
    for (const [text, target] of [
      ['Ask @model:gpt-5.4.', 'gpt-5.4'],
      ['Ask @model:gpt-5.4, then stop', 'gpt-5.4'],
      ['Is it @model:claude-opus-5-5?!', 'claude-opus-5-5'],
      ['(@model:claude-opus-5-5)', 'claude-opus-5-5'],
      ['[@model:claude-opus-5-5]', 'claude-opus-5-5'],
      ['use "@model:x" or\n@model:gemini-3-pro:', 'gemini-3-pro'],
    ] as const) {
      const segments = splitModelMentions(text);
      expect(mentions(text).map((s) => s.target), text).toEqual([target]);
      expect(joined(segments), text).toBe(text);
    }
    expect(splitModelMentions('Ask @model:gpt-5.4.')).toEqual([
      { kind: 'text', text: 'Ask ' },
      { kind: 'mention', text: '@model:gpt-5.4', target: 'gpt-5.4', provider: null, model: 'gpt-5.4' },
      { kind: 'text', text: '.' },
    ]);
  });

  it('leaves a token that names no known model as text', () => {
    expectPlain('Send it to @model:fast please');
    expectPlain('@model:provider-alpha/model-sonnet');
    expectPlain('@model:not-a-real-thing-9');
  });

  it('leaves a malformed token as text', () => {
    for (const text of [
      '@model:',
      'Ask @model: claude-opus-5-5',
      '@model:/claude-opus-5-5',
      '@model:anthropic/',
      '@model:anthropic//claude-opus-5-5',
      '@model:-claude-opus-5-5',
      '@model:claude<b>',
      '@model:claude-opus-5-5[1m]',
      'mail someone@model:claude-opus-5-5',
      '@@model:claude-opus-5-5',
      '@model:claude-opus-5-5@model:gpt-5.4',
      '@Model:claude-opus-5-5',
      '@model:...',
    ]) {
      expectPlain(text);
    }
  });

  it('always joins back to the text it was given', () => {
    for (const text of [
      '  @model:claude-opus-5-5  \n\n\t@model:gpt-5.4\r\n',
      '@model:claude-opus-5-5@model:gpt-5.4',
      '@model:fast @model:gpt-5.4 @model: @model:claude-opus-5-5...',
      'no token at all',
    ]) {
      expect(joined(splitModelMentions(text)), text).toBe(text);
    }
  });
});

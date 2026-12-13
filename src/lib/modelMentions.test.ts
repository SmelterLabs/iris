import { describe, expect, it } from 'vitest';
import {
  extractModelMentions,
  filterModelMentionCandidates,
  formatModelMention,
  hasIrisModelsBackend,
  knownMentionTargets,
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

  it('leaves a token that runs into an opening bracket out, and still finds the one in the brackets', () => {
    expect(extractModelMentions('use @model:provider-beta/gpt-5.4(@model:model-opus)').map((m) => m.target)).toEqual([
      'model-opus',
    ]);
    expect(extractModelMentions('@model:a[@model:b] {@model:c}').map((m) => m.target)).toEqual(['b', 'c']);
    expect(extractModelMentions('foo@model:x(@model:model-opus)').map((m) => m.target)).toEqual(['model-opus']);
  });

  it('lists no malformed or run-together token of a draft', () => {
    for (const text of [
      '@model:',
      '@model:/model-opus',
      '@model:provider-alpha/',
      '@model:provider-alpha//model-opus',
      '@model:-model-opus',
      '@model:model<b>',
      '@model:model-opus[1m]',
      'mail someone@model:model-opus',
      '@model:model-opus@model:gpt-5.4',
      '@model:...',
    ]) {
      expect(extractModelMentions(text), text).toEqual([]);
    }
  });

  it('lists a well-formed token of a draft whether or not the model is a known one', () => {
    // The draft is not checked against what the agent offers; a sent message is.
    expect(extractModelMentions('@model:provider-alpha/not-listed').map((m) => m.target)).toEqual([
      'provider-alpha/not-listed',
    ]);
    expect(splitModelMentions('@model:provider-alpha/not-listed')).toEqual([
      { kind: 'text', text: '@model:provider-alpha/not-listed' },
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

  it('finds a mention in brackets right after a token that is not one', () => {
    for (const text of [
      'foo@model:x(@model:gpt-5.4)',
      'see name@model:x[@model:gpt-5.4]',
      '@model:fast(@model:gpt-5.4)',
      '@model:claude-opus-5-5(@model:gpt-5.4)',
      'a@model:{@model:gpt-5.4}',
    ]) {
      const segments = splitModelMentions(text);
      expect(mentions(text).map((s) => s.target), text).toEqual(['gpt-5.4']);
      expect(joined(segments), text).toBe(text);
    }
    expect(splitModelMentions('foo@model:x(@model:gpt-5.4)')).toEqual([
      { kind: 'text', text: 'foo@model:x(' },
      { kind: 'mention', text: '@model:gpt-5.4', target: 'gpt-5.4', provider: null, model: 'gpt-5.4' },
      { kind: 'text', text: ')' },
    ]);
  });

  it('never takes an opening bracket into a target, and leaves a token that runs into one as text', () => {
    // `id[1m]` is one model id as far as the reader is concerned: not a pill with a tail.
    expectPlain('@model:claude-opus-5-5[1m]');
    expectPlain('@model:gpt-5.4(fast)');
    expectPlain('@model:gpt-5.4{');
    for (const text of ['(@model:gpt-5.4(', '@model:x(@model:y[@model:gpt-5.4', '@model:gpt-5.4 (and others)']) {
      for (const segment of mentions(text)) expect(segment.target, text).not.toMatch(/[(\[{]/);
      expect(joined(splitModelMentions(text)), text).toBe(text);
    }
    expect(mentions('@model:gpt-5.4 (and others)').map((s) => s.target)).toEqual(['gpt-5.4']);
  });

  describe('with what the agent offers', () => {
    const routing: DelegationRoutingResponse = {
      supported: true,
      configured: 'model_map',
      blockedReason: null,
      backends: [],
      modelMapOptions: [
        { name: 'fast', model: 'model-sonnet', provider: 'provider-alpha', description: 'Quick checks' },
        { name: 'Deep.Think', model: 'claude-opus-5-5', provider: '', description: '' },
      ],
    };
    const known = knownMentionTargets(OPTIONS, routing);
    const mentionsOffered = (text: string) =>
      splitModelMentions(text, known).flatMap((s) => (s.kind === 'mention' ? [s] : []));

    it('knows every token the composer offers, and no other', () => {
      const offered = filterModelMentionCandidates(OPTIONS, '', routing, 100);
      expect(offered.length).toBeGreaterThan(3);
      for (const candidate of offered) {
        const found = mentionsOffered(`Ask ${candidate.token} now`);
        expect(found.map((s) => s.text), candidate.token).toEqual([candidate.token]);
      }
      // A provider that is not signed in is not offered, so its model is not a pill either.
      expect(known.has('provider-offline/hidden-model')).toBe(false);
      expect(splitModelMentions('@model:provider-offline/hidden-model', known)).toEqual([
        { kind: 'text', text: '@model:provider-offline/hidden-model' },
      ]);
    });

    it('draws a named route as a mention of the model it runs', () => {
      expect(splitModelMentions('Send it to @model:fast, please', known)).toEqual([
        { kind: 'text', text: 'Send it to ' },
        {
          kind: 'mention',
          text: '@model:fast',
          target: 'fast',
          provider: 'provider-alpha',
          model: 'model-sonnet',
          routeName: 'fast',
        },
        { kind: 'text', text: ', please' },
      ]);
      // Matched without regard to case; the typed text is kept, the configured name shown.
      expect(splitModelMentions('@model:deep.think', known)).toEqual([
        {
          kind: 'mention',
          text: '@model:deep.think',
          target: 'deep.think',
          provider: null,
          model: 'claude-opus-5-5',
          routeName: 'Deep.Think',
        },
      ]);
      // Routes are offered only while the model_map backend is the active one.
      const inactive = knownMentionTargets(OPTIONS, { ...routing, configured: 'default' });
      expect(splitModelMentions('@model:fast', inactive)).toEqual([{ kind: 'text', text: '@model:fast' }]);
    });

    it('draws a model of a custom provider, qualified or by its bare id', () => {
      expect(splitModelMentions('@model:provider-alpha/model-sonnet', known)).toEqual([
        {
          kind: 'mention',
          text: '@model:provider-alpha/model-sonnet',
          target: 'provider-alpha/model-sonnet',
          provider: 'provider-alpha',
          model: 'model-sonnet',
        },
      ]);
      expect(splitModelMentions('@model:model-opus.', known)).toEqual([
        { kind: 'mention', text: '@model:model-opus', target: 'model-opus', provider: 'provider-alpha', model: 'model-opus' },
        { kind: 'text', text: '.' },
      ]);
    });

    it('still knows a recognised model the agent does not list, and still refuses the rest', () => {
      expect(mentionsOffered('@model:anthropic/claude-opus-5-5')).toHaveLength(1);
      for (const text of ['@model:not-a-real-thing-9', 'name@model:fast', '@model:fast@model:fast', '@model:fast(x)']) {
        expect(splitModelMentions(text, known), text).toEqual([{ kind: 'text', text }]);
      }
    });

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

describe('the draft and the sent message read the same tokens', () => {
  const routing: DelegationRoutingResponse = {
    supported: true,
    configured: 'model_map',
    blockedReason: null,
    backends: [],
    modelMapOptions: [
      { name: 'fast', model: 'model-sonnet', provider: 'provider-alpha', description: 'Quick checks' },
      { name: 'deep~think', model: 'claude-opus-5-5', provider: '', description: '' },
    ],
  };
  const known = knownMentionTargets(OPTIONS, routing);

  /** Text, and the targets both readers must find in it (each once, in order). */
  const TABLE: Array<[name: string, text: string, targets: string[]]> = [
    ['no token', 'Summarise the release notes.', []],
    ['empty', '', []],
    ['plain', 'Ask @model:gpt-5.4 to review it', ['gpt-5.4']],
    ['whole text', '@model:anthropic/claude-opus-5-5', ['anthropic/claude-opus-5-5']],
    ['behind a router', '@model:openrouter/google/gemini-3-pro', ['openrouter/google/gemini-3-pro']],
    ['multiple', 'Have @model:claude-opus-5-5, @model:provider-beta/gpt-5.4 and\n@model:model-opus debate.', [
      'claude-opus-5-5',
      'provider-beta/gpt-5.4',
      'model-opus',
    ]],
    ['sentence punctuation', 'Is it @model:claude-opus-5-5?! Or @model:gpt-5.4: maybe.', ['claude-opus-5-5', 'gpt-5.4']],
    ['bracketed', '(@model:claude-opus-5-5) [@model:gpt-5.4] {@model:model-sonnet}', [
      'claude-opus-5-5',
      'gpt-5.4',
      'model-sonnet',
    ]],
    ['quoted', 'use "@model:gpt-5.4" or `@model:model-opus`', []],
    ['followed by a bracket after a space', '@model:gpt-5.4 (and others)', ['gpt-5.4']],
    ['runs into an opening bracket', '@model:claude-opus-5-5[1m] @model:gpt-5.4(fast) @model:gpt-5.4{', []],
    ['run-together', '@model:claude-opus-5-5@model:gpt-5.4', []],
    ['run-together routes', '@model:fast@model:fast', []],
    ['inside a word', 'mail someone@model:claude-opus-5-5', []],
    ['doubled @', '@@model:claude-opus-5-5', []],
    ['rejected, then valid in brackets', 'foo@model:x(@model:gpt-5.4)', ['gpt-5.4']],
    ['rejected, then valid: square', 'see name@model:x[@model:gpt-5.4]', ['gpt-5.4']],
    ['rejected, then valid: after a mention', '@model:claude-opus-5-5(@model:gpt-5.4)', ['gpt-5.4']],
    ['rejected, then valid: after a route', '@model:fast(@model:model-opus)', ['model-opus']],
    ['rejected, then valid: empty target', 'a@model:{@model:gpt-5.4}', ['gpt-5.4']],
    ['rejected chain', '@model:x(@model:y[@model:gpt-5.4', ['gpt-5.4']],
    ['malformed', '@model: @model:/a @model:anthropic/ @model:a//b @model:-a @model:a<b> @model:... @Model:gpt-5.4', []],
    ['named route', 'Send it to @model:fast, please', ['fast']],
    ['named route, other case', '@model:FAST', ['FAST']],
    ['named route that is no identifier', 'try @model:deep~think now', ['deep~think']],
    ['custom-provider model', '@model:provider-alpha/model-sonnet', ['provider-alpha/model-sonnet']],
    ['custom-provider model by its bare id', 'Ask @model:model-opus.', ['model-opus']],
    ['mixed', '@model:fast @model:provider-beta/gpt-5.4 @model: (@model:model-opus)...', [
      'fast',
      'provider-beta/gpt-5.4',
      'model-opus',
    ]],
  ];

  it.each(TABLE)('%s', (_name, text, targets) => {
    const drafted = extractModelMentions(text, known);
    const segments = splitModelMentions(text, known);
    const sent = segments.flatMap((s) => (s.kind === 'mention' ? [s] : []));

    expect(drafted.map((m) => m.target)).toEqual(targets);
    expect(sent.map((s) => s.target)).toEqual(targets);
    expect(drafted.map((m) => m.token)).toEqual(sent.map((s) => s.text));
    expect(segments.map((s) => s.text).join('')).toBe(text);
  });

  it('agree on a repeated mention, which the draft lists once', () => {
    const text = '@model:gpt-5.4 then @model:GPT-5.4 and @model:gpt-5.4.';
    const sent = splitModelMentions(text, known).flatMap((s) => (s.kind === 'mention' ? [s.target] : []));
    expect(sent).toEqual(['gpt-5.4', 'GPT-5.4', 'gpt-5.4']);
    expect(extractModelMentions(text, known).map((m) => m.target)).toEqual(['gpt-5.4']);
  });

  it('agree without the list of what the agent offers, for models Iris recognises', () => {
    for (const [, text] of TABLE) {
      const sent = splitModelMentions(text).flatMap((s) => (s.kind === 'mention' ? [s.target] : []));
      const drafted = extractModelMentions(text).map((m) => m.target);
      // Every pill is a draft mention; the draft also lists well-formed ids Iris cannot name.
      for (const target of sent) expect(drafted, text).toContain(target);
    }
  });
});

import { describe, expect, it } from 'vitest';
import {
  extractModelMentions,
  filterModelMentionCandidates,
  formatModelMention,
  hasIrisModelsBackend,
  mentionScopeAt,
  removeModelMention,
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

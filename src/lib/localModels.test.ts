import { describe, expect, it } from 'vitest';
import { managedModel, type LocalModelEntry } from './localModels';
import type { ModelProviderOption } from './types';

describe('managed local model bindings', () => {
  const binding = { endpointId: 'custom:demo', apiUrl: 'http://127.0.0.1:8080/v1', model: 'demo/exact' };
  const entry: LocalModelEntry = {
    agentId: 'agent-alpha', binding,
    settings: { start: { executable: '/example/start', args: [] }, stop: null, group: 'demo-gpu', conflictPort: null },
  };
  const provider: ModelProviderOption = {
    slug: 'custom:alias', aliases: [binding.endpointId], name: 'Demo', apiUrl: binding.apiUrl,
    endpointAgentIds: ['agent-alpha'], isUserDefined: true, isCurrent: false,
    authenticated: null, models: [binding.model], featuredModels: [],
  };

  it('requires the exact originating profile, endpoint identity, URL and model', () => {
    expect(managedModel([entry], 'agent-alpha', provider, binding.model)).toEqual(entry);
    expect(managedModel([entry], 'agent-beta', provider, binding.model)).toBeUndefined();
    expect(managedModel([entry], 'agent-alpha', { ...provider, apiUrl: 'http://127.0.0.1:8081/v1' }, binding.model)).toBeUndefined();
    expect(managedModel([entry], 'agent-alpha', { ...provider, aliases: [] }, binding.model)).toBeUndefined();
    expect(managedModel([entry], 'agent-alpha', provider, 'demo/other')).toBeUndefined();
    expect(managedModel([{ ...entry, stale: true }], 'agent-alpha', provider, binding.model)).toBeUndefined();
    expect(managedModel([entry, entry], 'agent-alpha', provider, binding.model)).toBeUndefined();
  });
});

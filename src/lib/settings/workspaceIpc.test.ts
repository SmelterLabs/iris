// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import * as transport from '../transport';
import { createHost, getWorkspace, listHostProfiles } from './workspaceIpc';

vi.mock('../transport', { spy: true });

afterEach(() => vi.resetAllMocks());

const input = { name: '', baseUrl: 'nowhere' } as Parameters<typeof createHost>[0];

it('reads a refused change the same in a browser as in the app', async () => {
  const refusal = { message: 'Check the address.', fields: [{ field: 'baseUrl', message: 'Not an address.' }] };
  vi.mocked(transport.hasBackendRuntime).mockReturnValue(true);
  const invoke = vi.mocked(transport.invokeCommand);

  // The app rejects with the object, the web server with its JSON text.
  for (const sent of [refusal, JSON.stringify(refusal)]) {
    invoke.mockRejectedValueOnce(sent);
    await expect(createHost(input, null)).rejects.toEqual(refusal);
  }
  for (const read of [getWorkspace, () => listHostProfiles('host-local')]) {
    invoke.mockRejectedValueOnce(JSON.stringify(refusal));
    await expect(read()).rejects.toEqual(refusal);
  }
  invoke.mockRejectedValueOnce('The gateway is offline.');
  await expect(createHost(input, null)).rejects.toBe('The gateway is offline.');
});

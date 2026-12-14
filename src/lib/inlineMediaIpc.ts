/**
 * IPC wrappers for resolving inline media in assistant replies and opening local files.
 */
import { hasBackendRuntime, invokeCommand, isTauriRuntime } from './transport';
import {
  classifyMediaExtension,
  mediaBasename,
  type InlineMediaMode,
  type InlineMediaResult,
} from './inlineMedia';

export async function resolveInlineMedia(
  agentId: string,
  path: string,
  mode: InlineMediaMode = 'inline',
): Promise<InlineMediaResult> {
  if (!hasBackendRuntime()) {
    return {
      status: 'unavailable',
      kind: classifyMediaExtension(path),
      name: mediaBasename(path),
      mime: null,
      size: null,
      width: null,
      height: null,
      dataUrl: null,
      streamUrl: null,
      local: false,
      openable: false,
      reason: 'Inline local media requires the Iris desktop app.',
    };
  }
  return invokeCommand<InlineMediaResult>('resolve_inline_media', { agentId, path, mode });
}

export async function openLocalMedia(agentId: string, path: string): Promise<void> {
  if (!isTauriRuntime()) return;
  await invokeCommand<void>('open_local_media', { agentId, path });
}

// Adapted from the Hermes Agent desktop client (MIT, see NOTICE.md in this folder).
/**
 * The per-vendor rows of the shared OpenAI-Realtime-shaped WebSocket transport
 * (`realtimeSocket.ts`): how each engine authenticates the socket, says a
 * line verbatim, takes a quiet note, keeps an idle socket open and ends at its
 * session cap.
 */

export type RealtimeSocketEngine = 'grok-live'

export interface RealtimeSocketVendor {
  label: string
  inputSampleRate: number
  /** WebSocket subprotocols carrying the minted secret. */
  protocols: (token: string) => string[]
  /** The client events that make the voice say `text` (the reply's next sentence). */
  sayEvents: (text: string) => Array<Record<string, unknown>>
  /** A quiet note for the model's context, on the channel this vendor's model acts on. */
  noteItem: (text: string) => Record<string, unknown>
  /** Send an empty audio append after this long without sending anything (server idle close), or null. */
  keepAliveMs: null | number
  /** The server's hard session cap: its close at the cap is a normal end, not a lost connection. */
  sessionLimitMs: null | number
}

function messageItem(role: 'system' | 'user', text: string): Record<string, unknown> {
  return {
    item: { content: [{ text, type: 'input_text' }], role, type: 'message' },
    type: 'conversation.item.create'
  }
}

export const REALTIME_SOCKET_VENDORS: Readonly<Record<RealtimeSocketEngine, RealtimeSocketVendor>> = {
  'grok-live': {
    inputSampleRate: 16_000,
    keepAliveMs: null,
    label: 'Grok Voice',
    noteItem: text => messageItem('system', text),
    protocols: token => [`xai-client-secret.${token}`],
    sayEvents: text => [
      {
        item: { content: [{ text, type: 'output_text' }], interruptible: true, role: 'assistant', type: 'force_message' },
        type: 'conversation.item.create'
      }
    ],
    sessionLimitMs: null
  }
}

/** Why the server's close ended the call: a normal end at the service's limit, or a lost link. */
export function closeReason(code: number, elapsedMs: number, sessionLimitMs: null | number): string {
  if (sessionLimitMs !== null && elapsedMs >= sessionLimitMs - 5_000) {
    return 'session_limit'
  }

  return code === 1000 ? 'closed' : 'connection_lost'
}

// Adapted from the Hermes Agent desktop client (MIT, see NOTICE.md in this folder).
import { GeminiLiveSession } from './geminiLive'
import { VoiceLiveSession } from './gptLive'
import { RealtimeSocketLiveSession } from './realtimeSocket'
import type { VoiceLiveHandlers, VoiceLiveStatus, VoiceLiveTransport } from './types'

/**
 * The live voice engines a call can run on, one row per vendor adapter. Every adapter implements
 * `VoiceLiveTransport`, so the call drives them through the same hand-off plumbing. The gateway
 * knows more engines than these; the ones without a row here are not offered.
 */
export const CALL_ENGINES = {
  'gpt-live': {
    create: (handlers: VoiceLiveHandlers, agentId: string): VoiceLiveTransport => new VoiceLiveSession(handlers, agentId),
    name: 'GPT-Live'
  },
  'grok-live': {
    create: (handlers: VoiceLiveHandlers, agentId: string): VoiceLiveTransport =>
      new RealtimeSocketLiveSession('grok-live', handlers, agentId),
    name: 'Grok Voice'
  },
  'gemini-live': {
    create: (handlers: VoiceLiveHandlers, agentId: string): VoiceLiveTransport => new GeminiLiveSession(handlers, agentId),
    name: 'Gemini Live'
  }
}

export type CallEngine = keyof typeof CALL_ENGINES

/** One engine as the voice button offers it, from the gateway's status. */
export interface EngineChoice {
  engine: CallEngine
  name: string
  available: boolean
  /** The credential a call would run on, in the gateway's words; null without one. */
  source: null | string
  /** Why a call cannot run on it, in the gateway's words. */
  reason: null | string
  /** A call starts on the subscription sign-in, so it draws on the plan's allowance. */
  onPlan: boolean
}

/**
 * The engines of `status` a call can run on, and the one the next call uses: the user's `pick`,
 * else the engine the gateway resolved, else the first one, taking the first of those that is
 * available. `chosen` is null only when the gateway reports none of them.
 */
export function engineChoices(
  status: VoiceLiveStatus,
  pick: CallEngine | null
): { choices: EngineChoice[]; chosen: EngineChoice | null } {
  const choices = (Object.keys(CALL_ENGINES) as CallEngine[]).flatMap((engine): EngineChoice[] => {
    const row = status.engines[engine]

    return row
      ? [
          {
            available: row.available,
            engine,
            name: CALL_ENGINES[engine].name,
            // Auto tries the subscription first (`speech/voice/live_auth.py`).
            onPlan: row.credentials?.subscription === true && (row.auth === 'auto' || row.auth === 'subscription'),
            reason: row.reason,
            source: row.source
          }
        ]
      : []
  })
  const preferred = [pick, status.mode].flatMap(engine => choices.filter(choice => choice.engine === engine))
  const ordered = [...preferred, ...choices]

  return { choices, chosen: ordered.find(choice => choice.available) ?? ordered[0] ?? null }
}

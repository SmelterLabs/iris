// Adapted from the Hermes Agent desktop client (MIT, see NOTICE.md in this folder).
import { invokeCommand } from '../transport'

/** The live (speech-to-speech) engines — `speech/voice/live_engines.py::LIVE_ENGINES`. */
export const LIVE_ENGINE_MODES = ['gpt-live', 'grok-live', 'gemini-live', 'elevenlabs-live'] as const

export type LiveEngineMode = (typeof LIVE_ENGINE_MODES)[number]

/** The subscription sign-in that also runs an engine (GPT-Live on ChatGPT, Grok Voice on a
 *  SuperGrok / X Premium+ account). Gemini Live has none: no Google plan covers Live. */
export const LIVE_ENGINE_SIGN_IN: Partial<
  Record<LiveEngineMode, { account: string; authKey: string; nous?: boolean; plan: string; provider: string }>
> = {
  // `nous`: the Nous tool gateway also runs GPT-Live on the user's paid Nous credits.
  'gpt-live': {
    account: 'ChatGPT',
    authKey: 'voice.gpt_live.auth',
    nous: true,
    plan: 'ChatGPT',
    provider: 'openai-codex'
  },
  'grok-live': { account: 'xAI', authKey: 'voice.grok_live.auth', plan: 'SuperGrok / X Premium+', provider: 'xai-oauth' }
}

/** `voice.voice_chat_mode`: `auto` resolves to the first live engine with a key, else chained. */
export type VoiceChatMode = 'auto' | 'chained' | LiveEngineMode

/** Whose account each live engine runs on (brand names, not translated). */
export const LIVE_ENGINE_VENDOR: Record<LiveEngineMode, string> = {
  'elevenlabs-live': 'ElevenLabs',
  'gemini-live': 'Google',
  'gpt-live': 'OpenAI',
  'grok-live': 'xAI'
}

export function isLiveEngineMode(mode: unknown): mode is LiveEngineMode {
  return typeof mode === 'string' && (LIVE_ENGINE_MODES as readonly string[]).includes(mode)
}

/** `voice.<engine>.auth`: which credential a live engine runs on (`speech/voice/live_auth.py`);
 *  `nous` only for an engine whose `LIVE_ENGINE_SIGN_IN` row says `nous`. */
export const LIVE_AUTH_MODES = ['auto', 'subscription', 'api_key', 'nous'] as const

export type LiveAuthMode = (typeof LIVE_AUTH_MODES)[number]

export interface LiveEngineStatus {
  available: boolean
  reason: null | string
  /** Which credential the engine runs on (e.g. `ChatGPT subscription`); null without one. */
  source: null | string
  model: string
  voice: string
  /** The configured preference; `api_key` for an engine no subscription covers. Absent from a
   *  backend that predates the choice. */
  auth?: LiveAuthMode
  /** Which credentials the profile holds (never the credentials); `nous` from an engine with a
   *  Nous route (a paid Nous account can run it). */
  credentials?: { apiKey: boolean; nous?: boolean; subscription: boolean }
  /** `refresh`: the Nous login has expired and the next call refreshes it (not verified yet). */
  nousLogin?: 'ready' | 'refresh'
}

/** A credential a live engine runs on (`speech/voice/live_auth.py` `KIND_*`). */
export type LiveCredentialKind = 'api_key' | 'nous' | 'subscription'

const LIVE_CREDENTIAL_KINDS: readonly LiveCredentialKind[] = ['api_key', 'nous', 'subscription']

/** A call that moved off a credential Auto tried earlier (`auth_fallback` on the session answer):
 *  that credential could not take it, so it runs on the next one. */
export interface LiveAuthFallback {
  reason: 'quota' | 'refused'
  detail: string
  /** Which credential could not take the call. */
  from: LiveCredentialKind
  /** Where the call moved. */
  to: LiveCredentialKind
}

function credentialKind(raw: unknown, otherwise: LiveCredentialKind): LiveCredentialKind {
  return LIVE_CREDENTIAL_KINDS.find(kind => kind === raw) ?? otherwise
}

export function parseAuthFallback(raw: unknown): LiveAuthFallback | null {
  if (!raw || typeof raw !== 'object') {
    return null
  }

  const record = raw as Record<string, unknown>

  return {
    detail: typeof record.detail === 'string' ? record.detail : '',
    from: credentialKind(record.from, 'subscription'),
    reason: record.reason === 'quota' ? 'quota' : 'refused',
    to: credentialKind(record.to, 'api_key')
  }
}

export interface VoiceLiveStatus {
  /** What config says (`auto` stays `auto`). */
  selected: VoiceChatMode
  /** What the next conversation mounts: `auto` resolved, never `auto`. */
  mode: Exclude<VoiceChatMode, 'auto'>
  /** Readiness of `mode`'s engine. */
  available: boolean
  reason: null | string
  model: string
  voice: string
  /** `voice.greeting`: the voice greets on connect. */
  greeting: boolean
  /** Every engine the backend knows, under the talked-to profile's keys. */
  engines: Partial<Record<LiveEngineMode, LiveEngineStatus>>
}

export interface LiveHistoryMessage {
  type: 'message'
  role: 'assistant' | 'developer' | 'user'
  content: Array<{ type: 'input_text' | 'output_text'; text: string }>
}

export interface LiveTranscriptFragment {
  speaker: 'assistant' | 'user'
  text: string
  /** On the call's own clock (GPT-Live: its session timeline; others: wall time), so fragments
   *  of both speakers order by when they were said, not when their text arrived. */
  startMs: number
  endMs: number
  /** When the user was last heard by the time the text arrived, on an engine whose transcript says
   *  only when it arrived (Gemini Live). */
  spokenAt?: number
  /** A user fragment's utterance (one per thing the user said; GPT-Live numbers them): whoever acts
   *  on an utterance (a delegation, a card answer, an aside) owns it, and nothing else may. */
  utterance?: number
  /** The vendor's conversation item the words belong to (one spoken reply, one transcribed user
   *  turn), when it names one. GPT-Live's transcript has no item ids. */
  item?: string
  /** The voice is reading out text Hermes handed it (`speak`, `wrapUp`): Hermes' answer, a card's
   *  question, already shown in the chat. Absent on the voice's own words. */
  relayed?: true
}

export interface VoiceLiveDelegationOptions {
  request?: string
  /** `aside`: the user spoke during the call and the voice opened no delegation for it (GPT-Live
   *  keeps a correction to the running task in its transcript); `request` is what they said. */
  action?: 'aside' | 'ask' | 'cancel' | 'steer'
  /** The utterance this acts on (`LiveTranscriptFragment.utterance`). */
  utterance?: number
}

export interface VoiceLiveTransport {
  readonly connected: boolean
  sessionId: null | string
  activeDelegationId: null | string
  start(history: LiveHistoryMessage[]): Promise<void>
  think(delegationId: null | string, content: string): void
  speak(delegationId: null | string, content: string): void
  /** Say one short line now on what the task is doing, from a new status note. */
  progress(delegationId: null | string, note: string): void
  /** The start of a long answer was spoken: close it in a sentence or two and point to the chat. */
  wrapUp(delegationId: null | string, fullAnswer: string, remainingItems: number): void
  instruct(content: string): void
  setMuted(muted: boolean): void
  close(): void
  /** The request was replaced: drop whatever of its reply is still waiting to be said. */
  dropQueuedSpeech?(): void
  /** The recent transcript window, newest last (re-read after a bare stop phrase settles). */
  contextWindow(): LiveTranscriptFragment[]
  /** Whether every word the user began to say before `at` is in `contextWindow()`. A tool call
   *  waits for that. Absent: the engine cannot tell, and the call waits until no more words come. */
  userWordsSettled?(at: number): boolean
}

export interface VoiceLiveHandlers {
  /** Live voice model asked the backend (Hermes) for help. `context` is the recent
   *  transcript window, newest last — GPT-Live delegations carry no text, while
   *  Gemini Live passes the explicit request/action via `options`. */
  onDelegation: (delegationId: string, context: LiveTranscriptFragment[], options?: VoiceLiveDelegationOptions) => Promise<void> | void
  /** Vendor-side error. `fatal` when the session is gone. */
  onError: (message: string, fatal: boolean) => void
  /** `session.closed` arrived (or the transport dropped without it). */
  onClosed: (reason: string, usageSeconds: null | number) => void
  /** Transcript deltas, for captions / live UI. */
  onTranscript?: (fragment: LiveTranscriptFragment) => void
  /** The vendor's cumulative live hypothesis of the user's words before their transcript (Grok's
   *  `input_audio_transcription.updated`); display only, the next user `onTranscript` replaces it. */
  onUserHearing?: (text: string) => void
  /** The call's (echo-cancelled) microphone capture is open: the live UI's level meter reads it. */
  onMicStream?: (stream: MediaStream) => void
  /** The user cut the voice off: of item `item`'s words only `heard` were played (its transcript
   *  ran ahead of the audio). */
  onTranscriptCut?: (item: string, heard: string) => void
  /** Assistant audio output level hint: the remote track is speaking. */
  onSpeakingChange?: (speaking: boolean) => void
  /** The engine's VAD heard the user start / stop talking. GPT-Live has no such event: its input
   *  transcript deltas (`onTranscript`) stand in. */
  onUserSpeaking?: (speaking: boolean) => void
  /** Auto moved this call off the subscription (plan refused or allowance spent) onto the API key. */
  onAuthFallback?: (fallback: LiveAuthFallback) => void
}

/** The receipt of a tool call made in a turn Iris asked for (a result, a status line, a close): the
 *  text such a turn is given can quote anyone, so nothing in it hands work off. */
export const NOT_ASKED_BY_USER = 'Not sent: the user did not ask for this.'

export const CLOSE_TIMEOUT_MS = 15_000
// Host candidates gather in a few ms (no STUN/TURN servers are configured) and the vendor
// answers with what it got, so never hold the call for a full gather.
export const ICE_GATHER_TIMEOUT_MS = 400
// Vendor cap: 500 tokens per append. ~4 chars/token, keep headroom.
export const APPEND_CHAR_LIMIT = 1_400
// How much conversation the backend receives per delegation.
const CONTEXT_WINDOW_MS = 5 * 60_000
// Bound by characters, not fragments: transcript deltas are a few words each, so a fragment cap
// silently dropped everything but the last ~30-60s of a long spoken request. Matches the gateway's
// voice_context limit (which keeps the newest tail).
const CONTEXT_MAX_CHARS = 6_000

function parseEngineStatus(raw: unknown): LiveEngineStatus | undefined {
  if (!raw || typeof raw !== 'object') {
    return undefined
  }

  const record = raw as Record<string, unknown>
  const held =
    record.credentials && typeof record.credentials === 'object' ? (record.credentials as Record<string, unknown>) : null

  return {
    ...((LIVE_AUTH_MODES as readonly unknown[]).includes(record.auth) && { auth: record.auth as LiveAuthMode }),
    ...(held && {
      credentials: {
        apiKey: held.api_key === true,
        ...(typeof held.nous === 'boolean' && { nous: held.nous }),
        subscription: held.subscription === true
      }
    }),
    ...((record.nous_login === 'ready' || record.nous_login === 'refresh') && { nousLogin: record.nous_login }),
    available: Boolean(record.available),
    model: typeof record.model === 'string' ? record.model : '',
    reason: typeof record.reason === 'string' ? record.reason : null,
    source: typeof record.source === 'string' ? record.source : null,
    voice: typeof record.voice === 'string' ? record.voice : ''
  }
}

function parseMode(raw: unknown): VoiceChatMode {
  return raw === 'auto' || isLiveEngineMode(raw) ? raw : 'chained'
}

/** The status route's answer, parsed where it enters. An older backend sends only
 *  `mode`/`available` for GPT-Live: that row is synthesized so the menu still offers it. */
export function parseVoiceLiveStatus(response: Record<string, unknown>): VoiceLiveStatus {
  const resolved = parseMode(response.mode)
  const mode = resolved === 'auto' ? 'chained' : resolved
  const rawEngines = response.engines && typeof response.engines === 'object' ? response.engines : {}
  const engines: VoiceLiveStatus['engines'] = {}

  for (const engine of LIVE_ENGINE_MODES) {
    const parsed = parseEngineStatus((rawEngines as Record<string, unknown>)[engine])

    if (parsed) {
      engines[engine] = parsed
    }
  }

  const top = parseEngineStatus(response) ?? { available: false, model: '', reason: null, source: null, voice: '' }

  if (!response.engines) {
    engines['gpt-live'] = top
  }

  return {
    ...top,
    engines,
    greeting: response.greeting === true,
    mode,
    selected: response.selected === undefined ? mode : parseMode(response.selected)
  }
}

/** One live-voice request to the gateway of `agentId`'s host, for that agent's profile.
 *  `configure` stores one `voice` setting of the profile: `{ key, value }`. `gemini-models` lists the
 *  Live models Google offers the profile's key. */
export function voiceLive<T>(
  agentId: string,
  action: 'configure' | 'gemini-models' | 'release' | 'session' | 'status',
  body?: unknown
): Promise<T> {
  return invokeCommand<T>('voice_live', { action, agentId, body: body ?? null })
}

/** The agent's live voice status, or null when its gateway has no live voice. */
export async function fetchVoiceLiveStatus(agentId: string): Promise<null | VoiceLiveStatus> {
  try {
    const response = await voiceLive<{ ok: boolean } & Record<string, unknown>>(agentId, 'status')

    return response?.ok ? parseVoiceLiveStatus(response) : null
  } catch {
    return null
  }
}

export interface GeminiLiveModels {
  models: Array<{ id: string; label: string }>
  /** The model Hermes uses when the profile names none. */
  default: string
}

/** The Gemini Live models the agent can choose from; null when its gateway cannot list them. */
export async function fetchGeminiLiveModels(agentId: string): Promise<GeminiLiveModels | null> {
  try {
    const answer = await voiceLive<GeminiLiveModels>(agentId, 'gemini-models')

    return answer?.default && answer.models.length > 0 ? answer : null
  } catch {
    return null
  }
}

/** The recent conversation a delegation carries, oldest first, bounded by time and total
 *  characters (newest kept). Shared by every engine's transcript. */
export function transcriptWindow(transcript: LiveTranscriptFragment[]): LiveTranscriptFragment[] {
  const last = transcript.at(-1)

  if (!last) {
    return []
  }

  const floor = last.endMs - CONTEXT_WINDOW_MS
  const kept: LiveTranscriptFragment[] = []
  let chars = 0

  for (let i = transcript.length - 1; i >= 0; i--) {
    const fragment = transcript[i]

    if (fragment.endMs < floor || chars + fragment.text.length > CONTEXT_MAX_CHARS) {
      break
    }

    chars += fragment.text.length
    kept.push(fragment)
  }

  return kept.reverse()
}

/** What a model-voiced engine is told when the call connects (`voice.greeting`'s line as the model). */
export function greetingInstruction(greeting: string): string {
  return `The call just connected. Greet the user now with one short line in your own words, like "${greeting}", then listen.`
}

/** Tell a model-voiced engine to say one progress line while the task runs. The call only asks
 *  for one when the status note is new, so the line always has something concrete to say. */
export function progressInstruction(note: string): string {
  return (
    `The user's task is still running; it is not finished. New status: ${note} ` +
    'Tell the user in one short first-person sentence the concrete thing being done right now, taken ' +
    'from that status only, such as "Searching the web for flight prices now." or "Running a command ' +
    'now, three steps in." Never say a line with nothing concrete in it, such as "still checking", ' +
    '"still on it" or "still working". Never say any part is done, added or ready, do not guess the ' +
    'result and do not call a tool.'
  )
}

/** The closing line after the start of a long answer, said as is (or paraphrased by GPT-Live). */
export function wrapUpLine(remainingItems: number): string {
  const more = remainingItems > 0 ? `There ${remainingItems === 1 ? 'is one more item' : `are ${remainingItems} more items`}` : "There's more"

  return `${more}; the full answer is in the chat.`
}

/** What a model-voiced engine is told to close a long answer whose start it already said. */
export function wrapUpInstruction(fullAnswer: string, remainingItems: number): string {
  return (
    "You have just said the start of Hermes' answer; the whole answer is shown in the chat. In at most " +
    'two short sentences, without repeating what was said, tell the user what else it covers' +
    (remainingItems > 0 ? ` (${remainingItems} more items)` : '') +
    ' and that the full answer is in the chat. Keep every number exact. Do not call a tool. ' +
    `Full answer: ${fullAnswer.slice(0, APPEND_CHAR_LIMIT)}`
  )
}

export function appendText(content: string): string {
  return content.replace(/\s+/g, ' ').trim().slice(0, APPEND_CHAR_LIMIT)
}

/** Split a reply into append-sized chunks on sentence boundaries. */
export function chunkForCommentary(text: string, limit = APPEND_CHAR_LIMIT): string[] {
  const clean = text.replace(/\s+/g, ' ').trim()

  if (!clean) {
    return []
  }

  if (clean.length <= limit) {
    return [clean]
  }

  const chunks: string[] = []
  let current = ''

  for (const sentence of clean.split(/(?<=[.!?])\s+/)) {
    if (sentence.length > limit) {
      if (current) {
        chunks.push(current)
        current = ''
      }

      for (let index = 0; index < sentence.length; index += limit) {
        chunks.push(sentence.slice(index, index + limit))
      }

      continue
    }

    const candidate = current ? `${current} ${sentence}` : sentence

    if (candidate.length > limit) {
      chunks.push(current)
      current = sentence
    } else {
      current = candidate
    }
  }

  if (current) {
    chunks.push(current)
  }

  return chunks
}

/** Seed history for a new Live session from the chat transcript (text turns only). */
export function toLiveHistory(
  turns: Array<{ role: 'assistant' | 'user'; text: string }>,
  maxMessages = 24,
  maxChars = 6_000
): LiveHistoryMessage[] {
  const out: LiveHistoryMessage[] = []
  let budget = maxChars

  for (const turn of [...turns].reverse()) {
    const text = turn.text.replace(/\s+/g, ' ').trim().slice(0, 1_200)

    if (!text) {
      continue
    }

    if (out.length >= maxMessages || budget - text.length < 0) {
      break
    }

    budget -= text.length
    out.unshift({
      content: [{ text, type: turn.role === 'assistant' ? 'output_text' : 'input_text' }],
      role: turn.role,
      type: 'message'
    })
  }

  return out
}

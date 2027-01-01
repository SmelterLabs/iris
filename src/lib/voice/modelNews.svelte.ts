/**
 * Says once that an engine's voice model changed. Hermes picks the model, so Iris only compares
 * what the gateway reports with what it reported before, and keeps no list of models. An engine
 * set to a moving name (`grok-voice-latest`) never changes here.
 */
import { modelDisplayName } from '../modelDisplay'
import { LIVE_ENGINE_MODES, type LiveEngineMode, type VoiceLiveStatus } from './types'

export const VOICE_MODELS_STORAGE_KEY = 'iris.voiceModels'

const ENGINE_NAMES: Record<LiveEngineMode, string> = {
  'elevenlabs-live': 'ElevenLabs',
  'gemini-live': 'Gemini Live',
  'gpt-live': 'GPT Live',
  'grok-live': 'Grok Voice'
}

interface Saved {
  /** The model of each agent's engine when it was last looked at, by `agent|engine`. */
  last: Record<string, string>
  /** Every model an engine had on a gateway, by `host|engine`: agents of one gateway share the news. */
  seen: Record<string, string[]>
  /** What is still to be read, by `host|engine`. */
  notes: Record<string, string>
}

/** The ChatGPT sign-in runs the same model under a name of its own (`gpt-live-1.1-codex`). */
const plainModel = (model: string) => model.trim().replace(/-codex$/, '')

const versionOf = (model: string) => /\d+(?:\.\d+)*/.exec(model)?.[0]

/** `GPT Live now uses 1.2`; the whole name when the version alone would not tell. */
export function modelNote(engine: LiveEngineMode, before: string, now: string): string {
  const version = versionOf(now)
  return `${ENGINE_NAMES[engine]} now uses ${version && version !== versionOf(before) ? version : modelDisplayName(now)}`
}

function load(): Saved {
  const empty: Saved = { last: {}, notes: {}, seen: {} }
  try {
    const saved = JSON.parse(localStorage.getItem(VOICE_MODELS_STORAGE_KEY) ?? 'null') as Saved | null
    const seen = Object.values(saved?.seen ?? {})
    return saved?.last && saved.notes && seen.every(Array.isArray) ? { ...empty, ...saved } : empty
  } catch {
    return empty
  }
}

export class VoiceModelNews {
  private saved = $state<Saved>(load())

  /** Compare a gateway's answer with the one before it. `chosen`: the user just changed a voice
   *  setting, so a different model is no news. */
  record(hostId: string, agentId: string, status: VoiceLiveStatus | null, chosen = false): void {
    for (const engine of LIVE_ENGINE_MODES) {
      const row = status?.engines[engine]
      const now = plainModel(row?.model ?? '')
      if (!row || !now) continue
      const agentKey = `${agentId}|${engine}`
      const hostKey = `${hostId}|${engine}`
      const before = this.saved.last[agentKey]
      const seen = this.saved.seen[hostKey] ?? []
      if (before === now && seen.includes(now)) continue
      if (before && before !== now && !seen.includes(now) && row.available && !chosen) {
        this.saved.notes[hostKey] = modelNote(engine, before, now)
      }
      this.saved.last[agentKey] = now
      if (!seen.includes(now)) this.saved.seen[hostKey] = [...seen, now]
      this.save()
    }
  }

  note(hostId: string, engine: LiveEngineMode | undefined): string | null {
    return (engine && this.saved.notes[`${hostId}|${engine}`]) ?? null
  }

  dismiss(hostId: string, engine: LiveEngineMode): void {
    if (!this.note(hostId, engine)) return
    delete this.saved.notes[`${hostId}|${engine}`]
    this.save()
  }

  private save(): void {
    try {
      localStorage.setItem(VOICE_MODELS_STORAGE_KEY, JSON.stringify(this.saved))
    } catch {
      // Storage full or off: the note may be shown again after a restart.
    }
  }
}

export const voiceModelNews = new VoiceModelNews()

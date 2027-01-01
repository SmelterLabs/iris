// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from 'vitest'
import { modelNote, VOICE_MODELS_STORAGE_KEY, VoiceModelNews } from './modelNews.svelte'
import { parseVoiceLiveStatus, type LiveEngineMode } from './types'

const status = (model: string, engine: LiveEngineMode = 'gpt-live', available = true) =>
  parseVoiceLiveStatus({ ok: true, mode: engine, engines: { [engine]: { available, model } } })

beforeEach(() => localStorage.clear())

describe('voice model news', () => {
  it('says nothing about the first model it sees, then announces a change once', () => {
    const news = new VoiceModelNews()
    news.record('host-a', 'alpha', status('gpt-live-1.1-codex'))
    expect(news.note('host-a', 'gpt-live')).toBeNull()

    news.record('host-a', 'alpha', status('gpt-live-1.2-codex'))
    expect(news.note('host-a', 'gpt-live')).toBe('GPT Live now uses 1.2')
    // Still there after a restart, until it is read.
    expect(new VoiceModelNews().note('host-a', 'gpt-live')).toBe('GPT Live now uses 1.2')

    news.dismiss('host-a', 'gpt-live')
    news.record('host-a', 'alpha', status('gpt-live-1.2-codex'))
    expect(news.note('host-a', 'gpt-live')).toBeNull()
    expect(new VoiceModelNews().note('host-a', 'gpt-live')).toBeNull()
  })

  it('tells it once per gateway, not once per agent', () => {
    const news = new VoiceModelNews()
    for (const agent of ['alpha', 'beta']) news.record('host-a', agent, status('gpt-live-1.1'))
    news.record('host-b', 'gamma', status('gpt-live-1.1'))
    news.record('host-a', 'alpha', status('gpt-live-1.2'))
    news.dismiss('host-a', 'gpt-live')
    news.record('host-a', 'beta', status('gpt-live-1.2'))
    expect(news.note('host-a', 'gpt-live')).toBeNull()
    news.record('host-b', 'gamma', status('gpt-live-1.2'))
    expect(news.note('host-b', 'gpt-live')).toBe('GPT Live now uses 1.2')
  })

  it('stays silent for a credential switch, the user\'s own choice, an engine that is not ready and a moving name', () => {
    const news = new VoiceModelNews()
    news.record('host-a', 'alpha', status('gpt-live-1.1-codex'))
    news.record('host-a', 'alpha', status('gpt-live-1.1'))
    news.record('host-a', 'alpha', status('gemini-3.8-live', 'gemini-live'))
    news.record('host-a', 'alpha', status('gemini-3.9-live', 'gemini-live'), true)
    news.record('host-a', 'alpha', status('grok-voice-latest', 'grok-live'))
    news.record('host-a', 'alpha', status('grok-voice-latest', 'grok-live'))
    news.record('host-a', 'alpha', status('eleven_realtime_v1_mini', 'elevenlabs-live', false))
    news.record('host-a', 'alpha', status('eleven_realtime_v2_mini', 'elevenlabs-live', false))
    news.record('host-a', 'alpha', null)
    for (const engine of ['gpt-live', 'gemini-live', 'grok-live', 'elevenlabs-live'] as const) {
      expect(news.note('host-a', engine)).toBeNull()
    }
  })

  it('names the whole model when the version did not change', () => {
    expect(modelNote('gemini-live', 'gemini-3.8-live', 'gemini-3.8-flash-live')).toBe('Gemini Live now uses Gemini 3.8 Flash Live')
    expect(modelNote('grok-live', 'grok-voice-latest', 'grok-voice-2')).toBe('Grok Voice now uses 2')
  })

  it('starts over from damaged storage', () => {
    for (const broken of ['{', '[]', '{"last":{},"notes":{},"seen":{"a":1}}']) {
      localStorage.setItem(VOICE_MODELS_STORAGE_KEY, broken)
      expect(() => new VoiceModelNews().record('host-a', 'alpha', status('gpt-live-1.1'))).not.toThrow()
    }
  })
})

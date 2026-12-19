import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { CALL_ENGINES, type CallEngine, engineChoices } from './engines'
import { parseVoiceLiveStatus } from './types'

const READY = { auth: 'auto', available: true, credentials: { api_key: false, subscription: true }, reason: null }
const KEY_ONLY = { auth: 'auto', available: true, credentials: { api_key: true, subscription: false }, reason: null }
/** The gateway's answer for a host without a Gemini key. */
const NO_GEMINI_KEY = {
  auth: 'api_key',
  available: false,
  credentials: { api_key: false, subscription: false },
  reason: 'no Gemini API key (set GEMINI_API_KEY, GOOGLE_API_KEY, or voice.gemini_live.api_key)',
  source: null
}
const MISSING = {
  auth: 'auto',
  available: false,
  credentials: { api_key: false, subscription: false },
  reason: 'no credential',
  source: null
}

function choose(mode: string, engines: Record<string, unknown>, pick: CallEngine | null = null) {
  return engineChoices(parseVoiceLiveStatus({ engines, mode, ok: true }), pick)
}

// The test page has no WebRTC of its own; these tests stand for a webview that has it.
beforeEach(() => vi.stubGlobal('RTCPeerConnection', class {}))
afterEach(() => vi.unstubAllGlobals())

describe('engineChoices', () => {
  it('offers GPT-Live, Grok Voice and Gemini Live only, whatever else the gateway reports', () => {
    const { choices } = choose('gpt-live', {
      'elevenlabs-live': READY,
      'gemini-live': { ...KEY_ONLY, auth: 'api_key', source: 'Gemini API key' },
      'gpt-live': { ...READY, source: 'ChatGPT subscription' },
      'grok-live': { ...READY, source: 'SuperGrok sign-in' }
    })

    expect(choices.map(choice => [choice.engine, choice.name, choice.source])).toEqual([
      ['gpt-live', 'GPT-Live', 'ChatGPT subscription'],
      ['grok-live', 'Grok Voice', 'SuperGrok sign-in'],
      ['gemini-live', 'Gemini Live', 'Gemini API key']
    ])
    expect(Object.keys(CALL_ENGINES)).toEqual(choices.map(choice => choice.engine))
  })

  it('carries the model the gateway reports, and none when it reports none', () => {
    const { choices } = choose('gpt-live', {
      'gemini-live': { ...KEY_ONLY, model: '  ' },
      'gpt-live': { ...KEY_ONLY, model: 'live-model-one', source: 'OpenAI API key' },
      'grok-live': READY
    })

    expect(choices.map(choice => choice.model)).toEqual(['live-model-one', null, null])
  })

  it('defaults to the engine the gateway resolved', () => {
    const engines = { 'gpt-live': READY, 'grok-live': READY }

    expect(choose('grok-live', engines).chosen?.engine).toBe('grok-live')
    expect(choose('gpt-live', engines).chosen?.engine).toBe('gpt-live')
  })

  it('defaults to the first ready engine when the gateway resolved one that is not offered', () => {
    expect(choose('elevenlabs-live', { 'gpt-live': MISSING, 'grok-live': READY }).chosen?.engine).toBe('grok-live')
    expect(choose('chained', { 'gpt-live': READY, 'grok-live': READY }).chosen?.engine).toBe('gpt-live')
  })

  it('keeps the pick of the user for the next call while that engine is ready', () => {
    const engines = { 'gpt-live': READY, 'grok-live': READY }

    expect(choose('gpt-live', engines, 'grok-live').chosen?.engine).toBe('grok-live')
    expect(choose('gpt-live', { ...engines, 'grok-live': MISSING }, 'grok-live').chosen?.engine).toBe('gpt-live')
  })

  it('carries the reason of an engine that is not set up, and still names one when none is ready', () => {
    const { choices, chosen } = choose('gpt-live', { 'gpt-live': MISSING, 'grok-live': MISSING })

    expect(choices.map(choice => [choice.available, choice.reason])).toEqual([
      [false, 'no credential'],
      [false, 'no credential']
    ])
    expect(chosen?.engine).toBe('gpt-live')
    expect(choose('chained', { 'elevenlabs-live': READY }).chosen).toBeNull()
  })

  it('offers Gemini Live without a key as unavailable with the reason, and leaves the others as they are', () => {
    const { choices, chosen } = choose('gpt-live', {
      'gemini-live': NO_GEMINI_KEY,
      'gpt-live': READY,
      'grok-live': READY
    })

    expect(choices.map(choice => [choice.engine, choice.available, choice.onPlan])).toEqual([
      ['gpt-live', true, true],
      ['grok-live', true, true],
      ['gemini-live', false, false]
    ])
    expect(choices[2].reason).toBe(NO_GEMINI_KEY.reason)
    expect(chosen?.engine).toBe('gpt-live')
    // Resolved by the gateway or picked by the user, an engine without its key is never the call's.
    expect(choose('gemini-live', { 'gemini-live': NO_GEMINI_KEY, 'grok-live': READY }, 'gemini-live').chosen?.engine).toBe(
      'grok-live'
    )
  })

  it('knows when a call starts on the subscription sign-in', () => {
    const { choices } = choose('gpt-live', {
      'gpt-live': { ...READY, auth: 'api_key', credentials: { api_key: true, subscription: true } },
      'grok-live': READY
    })

    expect(choices.map(choice => choice.onPlan)).toEqual([false, true])
    expect(choose('grok-live', { 'grok-live': KEY_ONLY }).choices[0].onPlan).toBe(false)
  })

  it('offers GPT-Live as unavailable in a webview without WebRTC, and calls on Grok Voice instead', () => {
    vi.stubGlobal('RTCPeerConnection', undefined)

    const { choices, chosen } = choose('gpt-live', { 'gpt-live': READY, 'grok-live': READY }, 'gpt-live')

    expect(choices.map(choice => [choice.engine, choice.available, choice.webviewLimit, choice.reason])).toEqual([
      ['gpt-live', false, true, "GPT-Live needs WebRTC, which this system's webview does not have"],
      ['grok-live', true, false, null]
    ])
    expect(chosen?.engine).toBe('grok-live')
  })
})

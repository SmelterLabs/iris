// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { VoiceLiveSession } from './gptLive'

/** The dialect the gateway names in its session answer, set per test. */
const gateway = vi.hoisted(() => ({ protocol: 'live' }))

vi.mock('../transport', () => ({
  invokeCommand: async () => ({
    ok: true,
    protocol: gateway.protocol,
    session: { id: 'sess_1' },
    transport: { sdp: 'answer-sdp', type: 'answer' }
  })
}))

class FakeChannel extends EventTarget {
  readyState = 'connecting'
  sent: Array<Record<string, unknown>> = []

  send(raw: string): void {
    this.sent.push(JSON.parse(raw) as Record<string, unknown>)
  }

  open(): void {
    this.readyState = 'open'
    this.dispatchEvent(new Event('open'))
  }

  close(): void {
    this.readyState = 'closed'
  }
}

/** Stands in for the vendor connection; nothing leaves the test. */
class FakePeer extends EventTarget {
  static last: FakePeer
  readonly channel = new FakeChannel()
  readonly connectionState = 'new'
  readonly iceGatheringState = 'complete'
  localDescription: null | { sdp: string } = null
  /** Whether each microphone track was live at the moment it joined the connection. */
  addedLive: boolean[] = []

  constructor() {
    super()
    FakePeer.last = this
  }

  addTrack(track: { enabled: boolean }): void {
    this.addedLive.push(track.enabled)
  }

  createDataChannel(): FakeChannel {
    return this.channel
  }

  async createOffer() {
    return { sdp: 'offer-sdp', type: 'offer' }
  }

  async setLocalDescription(offer: { sdp: string }): Promise<void> {
    this.localDescription = offer
  }

  async setRemoteDescription(): Promise<void> {}

  close(): void {}
}

class FakeAudio {
  autoplay = false
  muted = false
  srcObject: unknown = null
  pause(): void {}
}

/** A call whose microphone permission prompt stays open until `allow`. */
function startCall() {
  const track = { enabled: true, stop: vi.fn() }
  const stream = { getAudioTracks: () => [track], getTracks: () => [track] }
  let allow: () => void = () => undefined
  const prompt = new Promise(resolve => (allow = () => resolve(stream)))

  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: () => prompt }
  })

  const session = new VoiceLiveSession({ onClosed: vi.fn(), onDelegation: vi.fn(), onError: vi.fn() }, 'agent-alpha')
  const started = session.start([])

  return { allow, peer: FakePeer.last, session, started, track }
}

describe('VoiceLiveSession mute while the call connects', () => {
  beforeEach(() => {
    gateway.protocol = 'live'
    // Without an AudioContext the optional talk-over tap opens no second capture.
    vi.stubGlobal('AudioContext', undefined)
    vi.stubGlobal('Audio', FakeAudio)
    vi.stubGlobal('RTCPeerConnection', FakePeer)
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    Reflect.deleteProperty(window.navigator, 'mediaDevices')
  })

  it('a mute pressed during the permission prompt keeps the microphone off until it is lifted', async () => {
    const { allow, peer, session, started, track } = startCall()

    session.setMuted(true)
    allow()
    await started

    expect(peer.addedLive).toEqual([false])
    expect(track.enabled).toBe(false)

    peer.channel.open()
    expect(track.enabled).toBe(false)
    expect(peer.channel.sent.map(event => event.type)).toEqual(['session.input_audio.mute'])

    session.setMuted(false)
    expect(track.enabled).toBe(true)
    expect(peer.channel.sent.at(-1)?.type).toBe('session.input_audio.unmute')
    session.close()
  })

  it('names the mute in the dialect the gateway opened the call with', async () => {
    gateway.protocol = 'frameless_bidi'
    const { allow, peer, session, started } = startCall()

    session.setMuted(true)
    allow()
    await started
    peer.channel.open()

    expect(peer.channel.sent.map(event => event.type)).toEqual(['input_audio.pause'])
    session.close()
  })

  it('a mute pressed after the microphone opened is sent once the channel opens', async () => {
    const { allow, peer, session, started, track } = startCall()

    allow()
    await started
    session.setMuted(true)
    expect(track.enabled).toBe(false)
    expect(peer.channel.sent).toEqual([])

    peer.channel.open()
    expect(peer.channel.sent.map(event => event.type)).toEqual(['session.input_audio.mute'])
    session.close()
  })

  it('a call that is not muted, or no longer muted, connects with a live microphone', async () => {
    const { allow, peer, session, started, track } = startCall()

    session.setMuted(true)
    session.setMuted(false)
    allow()
    await started
    peer.channel.open()

    expect(peer.addedLive).toEqual([true])
    expect(track.enabled).toBe(true)
    expect(peer.channel.sent).toEqual([])
    session.close()
  })
})

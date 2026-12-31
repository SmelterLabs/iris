// @vitest-environment jsdom
/**
 * The voice preview against a scripted gateway and scripted vendor sockets: what each engine is
 * asked for, when the sample counts as playing, when it ends, and that everything it opened is
 * closed again.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const transport = vi.hoisted(() => ({ invokeCommand: vi.fn() }))
vi.mock('../transport', () => transport)

import { playVoicePreview, PREVIEW_LINE, PREVIEW_MS, PREVIEW_SILENCE_LIMIT_MS } from './preview'

/** Half a second of silent 24 kHz PCM16, base64. */
const AUDIO = btoa(String.fromCharCode(...new Uint8Array(24_000)))

class FakeSocket {
  static opened: FakeSocket[] = []
  readonly sent: Array<Record<string, unknown>> = []
  readyState = 0
  binaryType = 'blob'
  closed = false
  onopen: (() => void) | null = null
  onmessage: ((event: { data: unknown }) => void) | null = null
  onerror: (() => void) | null = null
  onclose: ((event: { code: number; reason: string }) => void) | null = null

  constructor(
    readonly url: string,
    readonly protocols?: string[]
  ) {
    FakeSocket.opened.push(this)
  }

  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>)
  }

  close() {
    this.closed = true
  }

  open() {
    this.readyState = 1
    this.onopen?.()
  }

  receive(frame: Record<string, unknown>) {
    this.onmessage?.({ data: JSON.stringify(frame) })
  }
}

/** Playback: each chunk's source node, so a test can end it. */
const sources: Array<{ onended: (() => void) | null }> = []
let contextsClosed = 0

class FakeAudioContext {
  readonly sampleRate = 24_000
  readonly destination = {}
  readonly currentTime = 0
  createBuffer(_channels: number, length: number, rate: number) {
    return { duration: length / rate, getChannelData: () => new Float32Array(length) }
  }
  createBufferSource() {
    const source = { buffer: null, connect: () => undefined, onended: null as (() => void) | null, start: () => undefined, stop: () => undefined }
    sources.push(source)
    return source
  }
  createGain() {
    return { connect: () => undefined, gain: { value: 1 } }
  }
  createMediaStreamDestination() {
    return { stream: { getAudioTracks: () => [{ kind: 'audio' }] } }
  }
  close() {
    contextsClosed += 1
    return Promise.resolve()
  }
}

async function flush() {
  for (let i = 0; i < 8; i++) await Promise.resolve()
}

function start(engine: 'gemini-live' | 'gpt-live' | 'grok-live', voice: string) {
  const onPlaying = vi.fn()
  const outcome = { error: null as Error | null, ended: false }
  const preview = playVoicePreview('agent-alpha', engine, voice, onPlaying)
  preview.done.then(
    () => (outcome.ended = true),
    (error: Error) => {
      outcome.ended = true
      outcome.error = error
    }
  )
  return { onPlaying, outcome, preview }
}

beforeEach(() => {
  vi.useFakeTimers()
  FakeSocket.opened = []
  sources.length = 0
  contextsClosed = 0
  transport.invokeCommand.mockReset()
  vi.stubGlobal('WebSocket', FakeSocket)
  vi.stubGlobal('AudioContext', FakeAudioContext)
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('voice preview', () => {
  it('Grok Voice: the gateway grant with the chosen voice, the line said verbatim, played, then closed', async () => {
    transport.invokeCommand.mockResolvedValue({
      ok: true,
      session_update: { session: { instructions: 'persona', voice: 'ara' }, type: 'session.update' },
      token: 'grant-token',
      url: 'wss://voice.example.test/realtime'
    })
    const { onPlaying, outcome } = start('grok-live', 'eve')
    await flush()

    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'session',
      agentId: 'agent-alpha',
      body: { engine: 'grok-live', history: [] }
    })
    const socket = FakeSocket.opened[0]
    expect(socket.protocols).toEqual(['xai-client-secret.grant-token'])
    socket.open()
    expect(socket.sent[0]).toEqual({ session: { instructions: 'persona', voice: 'eve' }, type: 'session.update' })

    socket.receive({ type: 'session.updated' })
    socket.receive({ type: 'session.updated' })
    expect(socket.sent.slice(1)).toEqual([
      {
        item: { content: [{ text: PREVIEW_LINE, type: 'output_text' }], interruptible: true, role: 'assistant', type: 'force_message' },
        type: 'conversation.item.create'
      }
    ])

    socket.receive({ delta: AUDIO, item_id: 'item-1', type: 'response.output_audio.delta' })
    expect(onPlaying).toHaveBeenCalledTimes(1)
    socket.receive({ type: 'response.done' })
    expect(outcome.ended).toBe(false)
    // The last chunk finished playing: the line is over.
    sources.at(-1)?.onended?.()
    await flush()
    expect(outcome).toEqual({ ended: true, error: null })
    expect(socket.closed).toBe(true)
    expect(contextsClosed).toBe(1)
  })

  it('Gemini Live: a token minted for the chosen voice, the line asked for, cut at the sample length', async () => {
    transport.invokeCommand.mockResolvedValue({
      model: 'live-model-three',
      ok: true,
      token: 'single-use',
      ws_url: 'wss://live.example.test/socket'
    })
    const { onPlaying, outcome } = start('gemini-live', 'Puck')
    await flush()

    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'session',
      agentId: 'agent-alpha',
      body: { engine: 'gemini-live', history: [], voice: 'Puck' }
    })
    const socket = FakeSocket.opened[0]
    expect(socket.url).toBe('wss://live.example.test/socket?access_token=single-use')
    socket.open()
    expect(socket.sent[0]).toEqual({ setup: { model: 'models/live-model-three' } })
    socket.receive({ setupComplete: {} })
    expect(String((socket.sent[1].realtimeInput as { text: string }).text)).toContain(PREVIEW_LINE)

    socket.receive({ serverContent: { modelTurn: { parts: [{ inlineData: { data: AUDIO, mimeType: 'audio/pcm;rate=24000' } }] } } })
    expect(onPlaying).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(PREVIEW_MS)
    await flush()
    expect(outcome).toEqual({ ended: true, error: null })
    expect(socket.closed).toBe(true)
  })

  it('says why the gateway refused, and opens nothing', async () => {
    transport.invokeCommand.mockRejectedValue('no Gemini API key')
    const { onPlaying, outcome } = start('gemini-live', 'Kore')
    await flush()

    expect(outcome.error?.message).toBe('no Gemini API key')
    expect(onPlaying).not.toHaveBeenCalled()
    expect(FakeSocket.opened).toHaveLength(0)
  })

  it('a socket closed before the voice spoke fails with its reason', async () => {
    transport.invokeCommand.mockResolvedValue({ model: 'm', ok: true, token: 't', ws_url: 'wss://live.example.test/socket' })
    const { outcome } = start('gemini-live', 'Kore')
    await flush()
    FakeSocket.opened[0].onclose?.({ code: 1011, reason: 'Quota exceeded.' })
    await flush()

    expect(outcome.error?.message).toBe('Quota exceeded.')
  })

  it('stopped while the grant is on its way: no socket is opened once it arrives', async () => {
    let grant: (value: unknown) => void = () => undefined
    transport.invokeCommand.mockReturnValue(new Promise(resolve => (grant = resolve)))
    const { outcome, preview } = start('grok-live', 'eve')
    preview.stop()
    await flush()
    expect(outcome).toEqual({ ended: true, error: null })

    grant({ ok: true, session_update: { session: {} }, token: 't', url: 'wss://voice.example.test/realtime' })
    await flush()
    expect(FakeSocket.opened).toHaveLength(0)
  })

  it('a session slow to open does not use up the time the voice has to answer', async () => {
    let grant: (value: unknown) => void = () => undefined
    transport.invokeCommand.mockReturnValue(new Promise(resolve => (grant = resolve)))
    const { outcome } = start('gemini-live', 'Kore')
    vi.advanceTimersByTime(PREVIEW_SILENCE_LIMIT_MS + 10_000)
    await flush()
    expect(outcome.ended).toBe(false)

    grant({ model: 'm', ok: true, token: 't', ws_url: 'wss://live.example.test/socket' })
    await flush()
    expect(FakeSocket.opened).toHaveLength(1)
    vi.advanceTimersByTime(PREVIEW_SILENCE_LIMIT_MS)
    await flush()
    expect(outcome.error?.message).toBe('The voice did not answer in time.')
  })

  it('gives up when the voice never speaks', async () => {
    transport.invokeCommand.mockResolvedValue({ model: 'm', ok: true, token: 't', ws_url: 'wss://live.example.test/socket' })
    const { outcome } = start('gemini-live', 'Kore')
    await flush()
    FakeSocket.opened[0].open()
    vi.advanceTimersByTime(PREVIEW_SILENCE_LIMIT_MS)
    await flush()

    expect(outcome.error?.message).toBe('The voice did not answer in time.')
    expect(FakeSocket.opened[0].closed).toBe(true)
  })

  it('GPT-Live needs WebRTC', async () => {
    vi.stubGlobal('RTCPeerConnection', undefined)
    const { outcome } = start('gpt-live', 'cedar')
    await flush()

    expect(outcome.error?.message).toContain('GPT-Live needs WebRTC')
    expect(transport.invokeCommand).not.toHaveBeenCalled()
  })

  /** A scripted WebRTC peer, its data channel, and a gateway that answers the offer with `session`. */
  function gptLivePeer(session: Record<string, unknown>) {
    const channel = {
      listeners: {} as Record<string, (event: { data?: unknown }) => void>,
      readyState: 'connecting',
      sent: [] as Array<Record<string, unknown>>,
      addEventListener(type: string, listener: (event: { data?: unknown }) => void) {
        this.listeners[type] = listener
      },
      close: vi.fn(),
      send(data: string) {
        this.sent.push(JSON.parse(data) as Record<string, unknown>)
      }
    }
    const peer = {
      addEventListener: vi.fn(),
      addTrack: vi.fn(),
      close: vi.fn(),
      createDataChannel: vi.fn(() => channel),
      createOffer: vi.fn(async () => ({ sdp: 'offer', type: 'offer' })),
      iceGatheringState: 'complete',
      localDescription: { sdp: 'v=0 offer\r\n' },
      setLocalDescription: vi.fn(async () => undefined),
      setRemoteDescription: vi.fn(async () => undefined)
    }
    // jsdom plays no media.
    vi.spyOn(HTMLMediaElement.prototype, 'pause').mockImplementation(() => undefined)
    vi.stubGlobal(
      'RTCPeerConnection',
      vi.fn(function () {
        return peer
      })
    )
    transport.invokeCommand.mockImplementation(async (_command: string, args: { action: string }) =>
      args.action === 'session' ? { ok: true, transport: { sdp: 'answer', type: 'answer' }, ...session } : { ok: true }
    )
    return { channel, peer }
  }

  it('GPT-Live on the ChatGPT sign-in: the voice is asked to say the line, not only handed it', async () => {
    const { channel } = gptLivePeer({ protocol: 'frameless_bidi' })
    const { onPlaying, preview } = start('gpt-live', 'sol')
    await flush()
    channel.readyState = 'open'
    channel.listeners.open({})
    channel.listeners.message({ data: JSON.stringify({ type: 'session.started' }) })

    expect(channel.sent).toHaveLength(1)
    expect(channel.sent[0]).toMatchObject({ channel: 'speakable', type: 'session.context.append' })
    const [{ text }] = channel.sent[0].content as Array<{ text: string }>
    expect(text).toContain(`Say exactly this line and nothing else, and do not call a tool: "${PREVIEW_LINE}"`)

    channel.listeners.message({ data: JSON.stringify({ item: { text: 'Hi there' }, type: 'output_transcript.added' }) })
    expect(onPlaying).toHaveBeenCalledTimes(1)
    preview.stop()
  })

  it('GPT-Live: a silent track and the offer go to the gateway, the line goes as commentary, a Nous session is released', async () => {
    const { channel, peer } = gptLivePeer({ release_id: 'nous-1' })
    const { outcome, preview } = start('gpt-live', 'cedar')
    await flush()

    expect(peer.addTrack).toHaveBeenCalledTimes(1)
    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'session',
      agentId: 'agent-alpha',
      body: { engine: 'gpt-live', history: [], sdp: 'v=0 offer\r\n' }
    })
    expect(peer.setRemoteDescription).toHaveBeenCalledWith({ sdp: 'answer', type: 'answer' })

    channel.readyState = 'open'
    channel.listeners.open({})
    channel.listeners.message({ data: JSON.stringify({ type: 'session.started' }) })
    vi.advanceTimersByTime(2_000)
    expect(channel.sent).toEqual([
      { content: PREVIEW_LINE, delegation_id: null, event_id: 'preview_say', type: 'session.commentary.append' }
    ])

    preview.stop()
    await flush()
    expect(outcome).toEqual({ ended: true, error: null })
    expect(channel.sent.at(-1)).toEqual({ type: 'session.close' })
    expect(channel.close).toHaveBeenCalled()
    expect(peer.close).toHaveBeenCalled()
    expect(transport.invokeCommand).toHaveBeenCalledWith('voice_live', {
      action: 'release',
      agentId: 'agent-alpha',
      body: { engine: 'gpt-live', release_id: 'nous-1' }
    })
  })
})

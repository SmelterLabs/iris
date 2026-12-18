/**
 * A voice preview: a couple of seconds of one engine's voice, heard in Settings → Voice.
 *
 * It opens a session through the same gateway route a call uses, so it runs on the engine's own
 * sign-in or API key, and no vendor credential reaches the webview. Nothing listens: no
 * microphone is opened (GPT-Live sends a silent track, since WebRTC needs one), and the voice is
 * asked to say one short line. The sample stops `PREVIEW_MS` after the voice is first heard, or
 * earlier when the voice has finished, and every socket, peer, audio graph and gateway session it
 * opened is closed with it.
 */
import type { CallEngine } from './engines'
import { waitForIceGathering } from './gptLive'
import { RealtimePlayback } from './realtimeSocketPlayback'
import { REALTIME_SOCKET_VENDORS } from './realtimeSocketVendors'
import { voiceLive } from './types'
import { decodeServerEvent, encodeClientEvent, parseWireProtocol } from './wire'

export const PREVIEW_LINE = 'Hi there, this is how I sound.'
/** How long the sample plays once the voice is heard. */
export const PREVIEW_MS = 2_500
/** Give up when no voice was heard this long after the preview started (the session request included). */
export const PREVIEW_SILENCE_LIMIT_MS = 25_000

/** What the model-voiced engines are told: a line to say, not a conversation to hold. */
const PREVIEW_INSTRUCTION = `[System] This is a short voice preview, not a conversation. Say exactly this line and nothing else, and do not call a tool: "${PREVIEW_LINE}"`

export interface VoicePreview {
  /** Settles when the sample has ended (played, stopped, or the voice finished early); rejects
   *  with the reason it could not be played. */
  readonly done: Promise<void>
  stop(): void
}

/** One preview as an engine's opener drives it. */
interface PreviewRun {
  readonly ended: boolean
  /** Run `step` when the preview ends (at once when it already has). */
  onTeardown(step: () => void): void
  /** The voice is audible: start the sample's clock. */
  heard(): void
  finish(): void
  fail(message: string): void
}

type Opener = (run: PreviewRun, agentId: string, voice: string) => Promise<void>

function closeSocket(socket: WebSocket): void {
  socket.onclose = null
  socket.onerror = null
  socket.onmessage = null
  socket.close()
}

/** GPT-Live: a WebRTC peer with a silent outbound track; the line goes as commentary. */
const openGptLive: Opener = async (run, agentId) => {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new Error("GPT-Live needs WebRTC, which this system's webview does not have.")
  }

  const peer = new RTCPeerConnection()
  run.onTeardown(() => peer.close())
  const context = new AudioContext()
  run.onTeardown(() => void context.close().catch(() => undefined))
  const silence = context.createMediaStreamDestination()

  for (const track of silence.stream.getAudioTracks()) {
    peer.addTrack(track, silence.stream)
  }

  const audio = new Audio()
  audio.autoplay = true
  run.onTeardown(() => {
    audio.pause()
    audio.srcObject = null
  })

  peer.addEventListener('track', event => {
    const stream = new MediaStream([event.track])
    audio.srcObject = stream
    void audio.play().catch(() => undefined)
    // The remote track carries silence until the voice speaks: read its level to know when it does.
    const analyser = context.createAnalyser()
    analyser.fftSize = 512
    context.createMediaStreamSource(stream).connect(analyser)
    const buffer = new Uint8Array(analyser.frequencyBinCount)
    let loudOnce = false
    let quietFrames = 0
    const probe = window.setInterval(() => {
      analyser.getByteTimeDomainData(buffer)
      const loud = buffer.some(sample => Math.abs(sample - 128) > 6)
      quietFrames = loud ? 0 : quietFrames + 1

      if (loud && !loudOnce) {
        loudOnce = true
        run.heard()
      }

      // A second of silence after the voice spoke: the line is over.
      if (loudOnce && quietFrames >= 10) {
        run.finish()
      }
    }, 100)
    run.onTeardown(() => window.clearInterval(probe))
  })

  const events = peer.createDataChannel('oai-events')
  let protocol = parseWireProtocol(undefined)
  let said = false
  const send = (event: Record<string, unknown>) => {
    if (events.readyState === 'open') {
      for (const frame of encodeClientEvent(protocol, event)) {
        events.send(JSON.stringify(frame))
      }
    }
  }
  const say = () => {
    if (!said && events.readyState === 'open') {
      said = true
      send({ content: PREVIEW_LINE, delegation_id: null, event_id: 'preview_say', type: 'session.commentary.append' })
    }
  }

  run.onTeardown(() => {
    send({ type: 'session.close' })
    events.close()
  })
  // The sign-in's dialect sends no `session.started`: say the line shortly after the channel opens.
  events.addEventListener('open', () => {
    const fallback = window.setTimeout(say, 1_500)
    run.onTeardown(() => window.clearTimeout(fallback))
  })
  events.addEventListener('message', ({ data }) => {
    const event = decodeServerEvent(JSON.parse(String(data)) as Record<string, unknown>) as {
      error?: { code?: null | string; message?: string }
      type?: string
    }

    if (event.type === 'session.started') {
      say()
    } else if (event.type === 'error' && event.error?.code !== 'context_injection_incomplete') {
      run.fail(event.error?.message || 'GPT-Live refused the preview.')
    } else if (event.type === 'session.closed') {
      run.finish()
    }
  })

  const offer = await peer.createOffer()
  await peer.setLocalDescription(offer)
  await waitForIceGathering(peer)
  const sdp = peer.localDescription?.sdp

  if (run.ended || !sdp) {
    return
  }

  const answer = await voiceLive<{ protocol?: string; release_id?: string; transport?: { sdp?: string } }>(
    agentId,
    'session',
    { engine: 'gpt-live', history: [], sdp }
  )
  const releaseId = answer?.release_id

  // A session on Nous credits is billed until the gateway ends it, also when the preview already stopped.
  if (releaseId) {
    run.onTeardown(() => void voiceLive(agentId, 'release', { engine: 'gpt-live', release_id: releaseId }).catch(() => undefined))
  }

  if (run.ended) {
    return
  }

  if (!answer?.transport?.sdp) {
    throw new Error('GPT-Live did not open a session.')
  }

  protocol = parseWireProtocol(answer.protocol)
  await peer.setRemoteDescription({ sdp: answer.transport.sdp, type: 'answer' })
}

/** Plays 24 kHz PCM16 chunks; the voice is done once its turn ended and the last chunk played. */
function pcmPlayer(run: PreviewRun) {
  let turnDone = false
  const playback = new RealtimePlayback(speaking => {
    if (speaking) {
      run.heard()
    } else if (turnDone) {
      run.finish()
    }
  })
  run.onTeardown(() => playback.close())

  return {
    play: (b64: string) => playback.play(b64, 'preview', 0),
    turnDone: () => {
      turnDone = true

      if (!playback.active) {
        run.finish()
      }
    }
  }
}

/** The socket's close before the line was said is the reason the preview failed. */
function watchSocket(run: PreviewRun, socket: WebSocket, label: string): void {
  socket.onerror = () => run.fail(`Could not connect to ${label}.`)
  socket.onclose = event => run.fail(event.reason || `${label} closed the preview.`)
  run.onTeardown(() => closeSocket(socket))
}

/** Grok Voice: the gateway's `session.update` with the chosen voice, then the line said verbatim. */
const openGrokVoice: Opener = async (run, agentId, voice) => {
  const grant = await voiceLive<{ session_update?: Record<string, unknown>; token?: string; url?: string }>(
    agentId,
    'session',
    { engine: 'grok-live', history: [] }
  )

  if (run.ended) {
    return
  }

  const { session_update: update, token, url } = grant ?? {}

  if (!token || !url || !update) {
    throw new Error('Grok Voice did not open a session.')
  }

  const vendor = REALTIME_SOCKET_VENDORS['grok-live']
  const player = pcmPlayer(run)
  const socket = new WebSocket(url, vendor.protocols(token))
  watchSocket(run, socket, vendor.label)
  const send = (event: Record<string, unknown>) => socket.send(JSON.stringify(event))
  let said = false

  socket.onopen = () => {
    const session = update.session && typeof update.session === 'object' ? update.session : {}
    send({ ...update, session: { ...session, voice } })
  }
  socket.onmessage = ({ data }) => {
    const event = JSON.parse(String(data)) as { audio?: string; delta?: string; error?: { message?: string }; type?: string }

    switch (event.type) {
      case 'session.updated':
        if (!said) {
          said = true
          vendor.sayEvents(PREVIEW_LINE).forEach(send)
        }

        return
      case 'response.audio.delta':
      case 'response.output_audio.delta':
        player.play(event.delta ?? event.audio ?? '')

        return
      case 'response.done':
        player.turnDone()

        return
      case 'error':
        run.fail(event.error?.message || 'Grok Voice refused the preview.')
    }
  }
}

/** Gemini Live: a token minted for the chosen voice; the line is asked for as text. */
const openGeminiLive: Opener = async (run, agentId, voice) => {
  const grant = await voiceLive<{ model?: string; token?: string; ws_url?: string }>(agentId, 'session', {
    engine: 'gemini-live',
    history: [],
    voice
  })

  if (run.ended) {
    return
  }

  const { model, token, ws_url: url } = grant ?? {}

  if (!token || !url || !model) {
    throw new Error('Gemini Live did not open a session.')
  }

  const player = pcmPlayer(run)
  const socket = new WebSocket(`${url}?access_token=${encodeURIComponent(token)}`)
  socket.binaryType = 'arraybuffer'
  watchSocket(run, socket, 'Gemini Live')
  const send = (frame: Record<string, unknown>) => socket.send(JSON.stringify(frame))

  socket.onopen = () => send({ setup: { model: model.startsWith('models/') ? model : `models/${model}` } })
  socket.onmessage = ({ data }) => {
    const text = typeof data === 'string' ? data : new TextDecoder().decode(data as ArrayBuffer)
    const frame = JSON.parse(text) as {
      serverContent?: { modelTurn?: { parts?: Array<{ inlineData?: { data?: string; mimeType?: string } }> }; turnComplete?: boolean }
      setupComplete?: unknown
    }

    if (frame.setupComplete) {
      send({ realtimeInput: { text: PREVIEW_INSTRUCTION } })
    }

    for (const part of frame.serverContent?.modelTurn?.parts ?? []) {
      if (part.inlineData?.data && (part.inlineData.mimeType ?? '').startsWith('audio/pcm')) {
        player.play(part.inlineData.data)
      }
    }

    if (frame.serverContent?.turnComplete) {
      player.turnDone()
    }
  }
}

const OPENERS: Record<CallEngine, Opener> = {
  'gemini-live': openGeminiLive,
  'gpt-live': openGptLive,
  'grok-live': openGrokVoice
}

/** Play a short sample of `voice` on `engine` for `agentId`'s profile. `onPlaying` runs once,
 *  when the voice is first heard. */
export function playVoicePreview(agentId: string, engine: CallEngine, voice: string, onPlaying: () => void): VoicePreview {
  const teardown: Array<() => void> = []
  let ended = false
  let heard = false
  let settle: (error?: Error) => void = () => undefined
  const done = new Promise<void>((resolve, reject) => {
    settle = error => (error ? reject(error) : resolve())
  })

  const end = (error?: Error) => {
    if (ended) {
      return
    }

    ended = true

    // Last opened, first closed: a data channel before its peer, a player before its context.
    for (const step of teardown.splice(0).reverse()) {
      step()
    }

    settle(error)
  }

  const run: PreviewRun = {
    get ended() {
      return ended
    },
    fail: message => end(new Error(message)),
    finish: () => end(),
    heard: () => {
      if (heard || ended) {
        return
      }

      heard = true
      window.clearTimeout(silence)
      onPlaying()
      const timer = window.setTimeout(() => end(), PREVIEW_MS)
      teardown.push(() => window.clearTimeout(timer))
    },
    onTeardown: step => (ended ? step() : teardown.push(step))
  }

  const silence = window.setTimeout(() => run.fail('The voice did not answer in time.'), PREVIEW_SILENCE_LIMIT_MS)
  teardown.push(() => window.clearTimeout(silence))
  // The gateway's refusals arrive as plain strings.
  OPENERS[engine](run, agentId, voice).catch((error: unknown) =>
    run.fail(error instanceof Error ? error.message : String(error))
  )

  return { done, stop: () => end() }
}

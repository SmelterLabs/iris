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
/** Give up when no voice was heard this long after the gateway opened the session. Opening one can
 *  itself take a while; that request has its own time limit. */
export const PREVIEW_SILENCE_LIMIT_MS = 20_000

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
  /** The gateway opened the session: the voice has `PREVIEW_SILENCE_LIMIT_MS` to be heard. */
  opened(): void
  /** The voice is audible: start the sample's clock. */
  heard(): void
  finish(): void
  fail(message: string): void
}

/** Ask the gateway for the preview's session. */
async function openSession<T>(run: PreviewRun, agentId: string, body: Record<string, unknown>): Promise<T> {
  const answer = await voiceLive<T>(agentId, 'session', body)
  run.opened()

  return answer
}

type Opener = (run: PreviewRun, agentId: string, voice: string) => Promise<void>

function closeSocket(socket: WebSocket): void {
  socket.onclose = null
  socket.onerror = null
  socket.onmessage = null
  socket.close()
}

/** GPT-Live: a WebRTC peer with a silent outbound track; the line goes as commentary. The Live API
 *  reads commentary aloud; on the ChatGPT sign-in a bare line with no conversation around it is
 *  usually taken in without a word, so there the voice is asked to say it. */
const openGptLive: Opener = async (run, agentId) => {
  if (typeof RTCPeerConnection === 'undefined') {
    throw new Error("GPT-Live needs WebRTC, which this system's webview does not have.")
  }

  const peer = new RTCPeerConnection()
  run.onTeardown(() => peer.close())
  peer.addEventListener('connectionstatechange', () => {
    if (peer.connectionState === 'failed') {
      run.fail('GPT-Live could not connect.')
    }
  })
  peer.addEventListener('iceconnectionstatechange', () => {
    if (peer.iceConnectionState === 'failed') {
      run.fail('GPT-Live WebRTC connection failed.')
    }
  })
  const context = new AudioContext()
  void context.resume?.().catch(() => undefined)
  run.onTeardown(() => void context.close().catch(() => undefined))
  const silence = context.createMediaStreamDestination()
  const zero = context.createGain()
  zero.gain.value = 0
  zero.connect(silence)
  // Drive the destination with a real zero-amplitude source so Chromium/WebView2 actually emits
  // silent Opus RTP frames; an unfed GainNode produces no packets and can stall server startup.
  const constant = context.createConstantSource?.()
  if (constant) {
    constant.offset.value = 0
    constant.connect(zero)
    constant.start()
    run.onTeardown(() => {
      try {
        constant.stop()
      } catch {
        // already stopped
      }
    })
  }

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
    void context.resume?.().catch(() => undefined)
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
        heardAny = true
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
  let heardAny = false
  const send = (event: Record<string, unknown>) => {
    if (events.readyState === 'open') {
      for (const frame of encodeClientEvent(protocol, event)) {
        events.send(JSON.stringify(frame))
      }
    }
  }
  const say = (eventId = 'preview_say') => {
    if (events.readyState === 'open') {
      said = true
      const content = protocol === 'frameless_bidi' ? PREVIEW_INSTRUCTION : PREVIEW_LINE
      send({ content, delegation_id: null, event_id: eventId, type: 'session.commentary.append' })
    }
  }

  run.onTeardown(() => {
    send({ type: 'session.close' })
    events.close()
  })
  // The sign-in's dialect sends no `session.started`: say the line shortly after the channel opens,
  // and retry once if the server hadn't finished initializing when the first append landed.
  events.addEventListener('open', () => {
    const delay = protocol === 'frameless_bidi' ? 600 : 1_500
    const fallback = window.setTimeout(() => {
      if (!said) say('preview_say')
    }, delay)
    const retry =
      protocol === 'frameless_bidi'
        ? window.setTimeout(() => {
            if (!heardAny && !run.ended) say('preview_say_retry')
          }, 3_000)
        : null
    run.onTeardown(() => {
      window.clearTimeout(fallback)
      if (retry !== null) window.clearTimeout(retry)
    })
  })
  events.addEventListener('close', () => {
    if (!heardAny && !run.ended) {
      run.fail('GPT-Live closed the preview.')
    }
  })
  events.addEventListener('message', ({ data }) => {
    const event = decodeServerEvent(JSON.parse(String(data)) as Record<string, unknown>) as {
      error?: { code?: null | string; message?: string }
      type?: string
    }

    if (event.type === 'session.started') {
      if (!said) say('preview_say')
    } else if (event.type === 'session.output_transcript.delta') {
      heardAny = true
      run.heard()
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

  const answer = await openSession<{ protocol?: string; release_id?: string; transport?: { sdp?: string } }>(run, agentId, {
    engine: 'gpt-live',
    history: [],
    sdp
  })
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
  const grant = await openSession<{ session_update?: Record<string, unknown>; token?: string; url?: string }>(run, agentId, {
    engine: 'grok-live',
    history: []
  })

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
  const grant = await openSession<{ model?: string; token?: string; ws_url?: string }>(run, agentId, {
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
  let silence: number | undefined
  let settle: (error?: Error) => void = () => undefined
  const done = new Promise<void>((resolve, reject) => {
    settle = error => (error ? reject(error) : resolve())
  })

  const end = (error?: Error) => {
    if (ended) {
      return
    }

    ended = true
    window.clearTimeout(silence)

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
    onTeardown: step => (ended ? step() : teardown.push(step)),
    opened: () => {
      if (!ended) {
        silence = window.setTimeout(() => run.fail('The voice did not answer in time.'), PREVIEW_SILENCE_LIMIT_MS)
      }
    }
  }

  // The gateway's refusals arrive as plain strings.
  OPENERS[engine](run, agentId, voice).catch((error: unknown) =>
    run.fail(error instanceof Error ? error.message : String(error))
  )

  return { done, stop: () => end() }
}

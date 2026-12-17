// Adapted from the Hermes Agent desktop client (MIT, see NOTICE.md in this folder).
// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { RealtimeSocketLiveSession } from './realtimeSocket'
import type { VoiceLiveHandlers } from './types'

// Protocol test: the real transport over a real WebSocket against a local server that replays
// the event sequence a Grok Voice call sends: session.created → session.updated →
// conversation.created, then per response response.created → response.output_item.added →
// response.output_audio(_transcript).delta → response.done, with `ping` in between. A function
// call is known from response.function_call_arguments.done and settled by its response's status.

/** The gateway's session answer, scripted per test. */
const gateway = vi.hoisted(() => ({ grant: null as unknown }))

vi.mock('../transport', () => ({ invokeCommand: async () => gateway.grant }))

interface ServerSocket {
  close(code: number, reason: string): void
  on(event: 'message', handler: (raw: unknown) => void): void
  send(data: string): void
}

interface Server {
  address(): { port: number }
  close(done: () => void): void
  on(event: 'connection', handler: (socket: ServerSocket, request: { headers: Record<string, unknown> }) => void): void
  once(event: 'listening', handler: () => void): void
}

interface WsModule {
  WebSocket: unknown
  WebSocketServer: new (options: Record<string, unknown>) => Server
}

// `ws` and Node ship no types here. `ws` is required rather than imported: the tests resolve
// imports for a browser, where the package is a stub without a server.
async function wsModule(): Promise<WsModule> {
  const moduleId = 'node:module'
  const { createRequire } = (await import(moduleId)) as { createRequire: (from: string) => (id: string) => unknown }

  return createRequire(import.meta.url)('ws') as WsModule
}

interface Script {
  server: Server
  url: string
  received: Array<Record<string, unknown>>
  peer: () => ServerSocket
}

const SESSION = { instructions: 'persona', tools: [{ name: 'ask_hermes', type: 'function' }] }
const SECRET_PROTOCOL = 'xai-client-secret.ephemeral-1'

async function startServer(): Promise<Script> {
  const received: Array<Record<string, unknown>> = []
  let peer: null | ServerSocket = null
  const { WebSocketServer } = await wsModule()
  const server = new WebSocketServer({
    // The client secret rides the subprotocol: a socket without it is refused.
    handleProtocols: (protocols: Set<string>) => (protocols.has(SECRET_PROTOCOL) ? SECRET_PROTOCOL : false),
    port: 0
  })

  server.on('connection', (socket, request) => {
    expect(String(request.headers['sec-websocket-protocol'])).toBe(SECRET_PROTOCOL)
    peer = socket
    socket.send(JSON.stringify({ session: { id: 'sess_1' }, type: 'session.created' }))
    socket.on('message', raw => {
      const event = JSON.parse(String(raw)) as Record<string, unknown>
      received.push(event)

      if (event.type === 'session.update') {
        socket.send(JSON.stringify({ session: event.session, type: 'session.updated' }))
        socket.send(JSON.stringify({ conversation: { id: 'conv_1' }, type: 'conversation.created' }))
      }
    })
  })
  await new Promise<void>(resolve => server.once('listening', () => resolve()))
  const { port } = server.address()

  return {
    peer: () => {
      if (!peer) {
        throw new Error('no client connected')
      }

      return peer
    },
    received,
    server,
    url: `ws://127.0.0.1:${port}/v1/realtime?model=grok-voice-latest`
  }
}

const emit = (socket: ServerSocket, ...events: Array<Record<string, unknown>>) => {
  for (const event of events) {
    socket.send(JSON.stringify(event))
  }
}

/** One assistant reply as a Grok Voice call sends it. */
function spokenResponse(id: string, transcript: string): Array<Record<string, unknown>> {
  const item = { id: `item_${id}`, role: 'assistant', type: 'message' }

  return [
    { response: { id, output: [], status: 'in_progress' }, type: 'response.created' },
    { item, type: 'conversation.item.added' },
    { item: { ...item, status: 'in_progress' }, response_id: id, type: 'response.output_item.added' },
    { content_index: 0, delta: 'AAAA', item_id: item.id, output_index: 0, response_id: id, type: 'response.output_audio.delta' },
    { type: 'ping' },
    { delta: transcript, item_id: item.id, response_id: id, type: 'response.output_audio_transcript.delta' },
    { item_id: item.id, response_id: id, transcript, type: 'response.output_audio_transcript.done' },
    { response: { id, status: 'completed' }, type: 'response.done' }
  ]
}

/** A response holding an ask_hermes call that ends `status` (`completed`, or cut by the user). */
function toolCallResponse(id: string, callId: string, request: string, status: 'cancelled' | 'completed') {
  const args = JSON.stringify({ request })
  const item = { call_id: callId, id: `item_${id}`, name: 'ask_hermes', type: 'function_call' }

  return [
    { response: { id, output: [], status: 'in_progress' }, type: 'response.created' },
    { item: { ...item, status: 'in_progress' }, response_id: id, type: 'response.output_item.added' },
    { call_id: callId, delta: args, item_id: item.id, response_id: id, type: 'response.function_call_arguments.delta' },
    { arguments: args, call_id: callId, item_id: item.id, name: 'ask_hermes', response_id: id, type: 'response.function_call_arguments.done' },
    ...(status === 'cancelled' ? [{ type: 'input_audio_buffer.speech_started' }] : []),
    { response: { id, status }, type: 'response.done' }
  ]
}

function handlers() {
  return {
    onClosed: vi.fn<VoiceLiveHandlers['onClosed']>(),
    onDelegation: vi.fn<VoiceLiveHandlers['onDelegation']>(),
    onError: vi.fn<VoiceLiveHandlers['onError']>(),
    onTranscript: vi.fn<NonNullable<VoiceLiveHandlers['onTranscript']>>()
  }
}

let script: Script

beforeEach(async () => {
  // A real client socket (ws, the same browser-shaped onopen/onmessage/onclose surface); jsdom's
  // own WebSocket global mixes realms with Node's Event class.
  vi.stubGlobal('WebSocket', (await wsModule()).WebSocket)
  script = await startServer()
  gateway.grant = {
    greeting: 'Hey, what can I do?',
    ok: true,
    session_update: { session: SESSION, type: 'session.update' },
    token: 'ephemeral-1',
    url: script.url
  }
  Object.defineProperty(window.navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: async () => ({ getAudioTracks: () => [], getTracks: () => [] }) }
  })
})

afterEach(async () => {
  vi.unstubAllGlobals()
  Reflect.deleteProperty(window.navigator, 'mediaDevices')
  await new Promise<void>(resolve => script.server.close(() => resolve()))
})

const forced = () =>
  script.received
    .filter(event => (event.item as { type?: string } | undefined)?.type === 'force_message')
    .map(event => ((event.item as { content: Array<{ text: string }> }).content[0] ?? { text: '' }).text)

describe('Grok Voice over a real socket', () => {
  it('greets, runs only the completed tool call, and reports a normal close', async () => {
    const h = handlers()
    const session = new RealtimeSocketLiveSession('grok-live', h, 'agent-alpha')
    await session.start([])

    // session.update first, then (on session.updated) the greeting as one forced line.
    await vi.waitFor(() => expect(forced()).toEqual(['Hey, what can I do?']))
    expect(script.received[0]).toEqual({ session: SESSION, type: 'session.update' })
    const peer = script.peer()
    emit(peer, ...spokenResponse('resp_greet', 'Hey, what can I do?'))
    await vi.waitFor(() => expect(h.onTranscript).toHaveBeenCalled())

    // The user asks for work, then cuts the reply off before it ends: the call must not run.
    emit(
      peer,
      { type: 'input_audio_buffer.speech_started' },
      { type: 'input_audio_buffer.speech_stopped' },
      { item_id: 'item_u1', transcript: 'delete my old branches', type: 'conversation.item.input_audio_transcription.completed' },
      ...toolCallResponse('resp_cut', 'call_cut', 'delete the old branches', 'cancelled')
    )
    // Then asks again, and this time the call completes: it runs exactly once.
    emit(peer, { type: 'input_audio_buffer.speech_stopped' })
    emit(peer, ...toolCallResponse('resp_ok', 'call_ok', 'list my open pull requests', 'completed'))
    await vi.waitFor(() => expect(h.onDelegation).toHaveBeenCalledTimes(1))
    expect(h.onDelegation.mock.calls[0][0]).toBe('call_ok')
    expect(h.onDelegation.mock.calls[0][2]).toEqual({ action: 'ask', request: 'list my open pull requests' })
    const outputs = () =>
      script.received.filter(event => (event.item as { type?: string } | undefined)?.type === 'function_call_output')
    await vi.waitFor(() => expect(outputs()).toHaveLength(1))
    expect((outputs()[0].item as { call_id: string }).call_id).toBe('call_ok')

    peer.close(1000, 'done')
    await vi.waitFor(() => expect(h.onClosed).toHaveBeenCalledTimes(1))
    expect(h.onClosed.mock.calls[0][0]).toBe('closed')
    expect(h.onError).not.toHaveBeenCalled()
  })

  it('a server that drops the link is a lost connection', async () => {
    const h = handlers()
    const session = new RealtimeSocketLiveSession('grok-live', h, 'agent-alpha')
    await session.start([])
    await vi.waitFor(() => expect(session.connected).toBe(true))

    script.peer().close(1011, 'server error')
    await vi.waitFor(() => expect(h.onClosed).toHaveBeenCalledTimes(1))
    expect(h.onClosed.mock.calls[0][0]).toBe('connection_lost')
  })
})

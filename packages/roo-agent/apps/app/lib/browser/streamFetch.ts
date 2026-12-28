import {
  STREAM_SOCKET_DONE,
  STREAM_SOCKET_PATH,
  type StreamSocketRequest,
  type StreamSocketResponse,
} from '@roo/shared/constants/stream-socket'

/** Smaller than the largest frame the server takes (16 MB). */
const FRAME_BYTES = 1024 * 1024

/**
 * fetch() for an answer of Roo's server that stays open. It travels over a
 * WebSocket, so it takes none of the six HTTP connections all of Roo's pages
 * share: a click on Done, Stop or Send always finds one free, however many
 * chats are working (see @roo/shared/constants/stream-socket).
 *
 * Takes what the callers use of fetch: a URL, a text body, a Content-Type and
 * a signal. Where no socket opens (a server from before this), nothing was
 * sent yet and it is an ordinary fetch.
 */
export const streamFetch = Object.assign(
  async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    init?.signal?.throwIfAborted()
    const url = new URL(input instanceof Request ? input.url : input)
    const socket = await openSocket(url.host, init?.signal)
    return socket ? exchange(socket, url, init) : fetch(input, init)
  },
  { preconnect: () => undefined },
) satisfies typeof fetch

/** Undefined where the server does not open one. */
function openSocket(
  host: string,
  signal: AbortSignal | null | undefined,
): Promise<WebSocket | undefined> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://${host}${STREAM_SOCKET_PATH}`)
    const abort = () => {
      socket.close()
      reject(signal?.reason)
    }
    const settle = (opened: WebSocket | undefined) => {
      signal?.removeEventListener('abort', abort)
      resolve(opened)
    }
    signal?.addEventListener('abort', abort, { once: true })
    socket.onopen = () => settle(socket)
    socket.onclose = () => settle(undefined)
  })
}

function exchange(
  socket: WebSocket,
  url: URL,
  init: RequestInit | undefined,
): Promise<Response> {
  const signal = init?.signal
  return new Promise((resolve, reject) => {
    let body: ReadableStreamDefaultController<Uint8Array> | undefined
    const end = (error?: unknown) => {
      socket.onmessage = null
      socket.onclose = null
      signal?.removeEventListener('abort', abort)
      socket.close()
      if (error === undefined) body?.close()
      else body?.error(error)
      // Without effect once there is a response.
      reject(error)
    }
    const abort = () => end(signal?.reason)
    if (signal?.aborted) return abort()
    signal?.addEventListener('abort', abort, { once: true })

    socket.binaryType = 'arraybuffer'
    socket.onmessage = ({ data }: MessageEvent<string | ArrayBuffer>) => {
      if (typeof data !== 'string') {
        body?.enqueue(new Uint8Array(data))
        return
      }
      const stream = new ReadableStream<Uint8Array>({
        start: (controller) => {
          body = controller
        },
        cancel: () => {
          body = undefined
          end()
        },
      })
      resolve(responseOf(JSON.parse(data), stream))
    }
    socket.onclose = ({ code }) => {
      const isWhole = body && code === STREAM_SOCKET_DONE
      // What fetch() throws when a connection breaks.
      const broken = body ? 'network error' : 'Failed to fetch'
      end(isWhole ? undefined : new TypeError(broken))
    }
    send(socket, url, init)
  })
}

function responseOf(
  { status, contentType }: StreamSocketResponse,
  body: ReadableStream<Uint8Array>,
): Response {
  // A Response with this status may not have a body.
  return new Response(status === 204 ? null : body, {
    status,
    headers: contentType ? { 'Content-Type': contentType } : undefined,
  })
}

function send(socket: WebSocket, url: URL, init: RequestInit | undefined) {
  const body = new TextEncoder().encode((init?.body as string | null) ?? '')
  const request: StreamSocketRequest = {
    method: init?.method ?? 'GET',
    path: `${url.pathname}${url.search}`,
    contentType: new Headers(init?.headers).get('content-type') ?? undefined,
    bodyBytes: body.byteLength,
  }
  socket.send(JSON.stringify(request))
  for (let at = 0; at < body.byteLength; at += FRAME_BYTES) {
    socket.send(body.subarray(at, at + FRAME_BYTES))
  }
}

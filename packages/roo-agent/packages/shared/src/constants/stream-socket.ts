/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * Shared by the server and the extension: how Roo's pages open an answer that
 * stays open (a chat at work, the background's events).
 *
 * Chrome allows six HTTP connections to the server for all of Roo's pages
 * together, so a few chats at work would leave none for a click on Done, a new
 * message or Stop. It counts WebSockets apart from those (255), so every such
 * answer travels over one of its own.
 *
 * One request per socket. The page sends a `StreamSocketRequest` as text, then
 * the body in binary frames. The server sends a `StreamSocketResponse` as text,
 * then the body in binary frames, and closes with STREAM_SOCKET_DONE. Any other
 * close means that the answer broke off.
 */

export const STREAM_SOCKET_PATH = '/stream-socket'
export const STREAM_SOCKET_DONE = 1000

export interface StreamSocketRequest {
  method: string
  /** Path and query on the server. */
  path: string
  contentType?: string
  bodyBytes: number
}

export interface StreamSocketResponse {
  status: number
  contentType?: string
}

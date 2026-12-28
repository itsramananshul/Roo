/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 *
 * What Roo says below a reply that was cut off or came back empty, so that it
 * does not look as if the agent simply stopped. The server says it, because
 * only then is it saved with the chat and shown in every view.
 */

import type { UIMessageChunk } from 'ai'

export const CONTENT_FILTER_NOTICE =
  'The server rejected the content being sent or generated. Try rephrasing and send it again.'

export const LENGTH_LIMIT_NOTICE =
  'The reply hit the model’s length limit and was cut off. Send “continue” to let it go on.'

export const EMPTY_REPLY_NOTICE =
  'The model returned an empty reply. Send your message again to retry.'

/** What a reply held so far, as far as the notice depends on it. */
export interface ReplyContent {
  hasText: boolean
  /** A tool call or a file. */
  hasOther: boolean
}

export function noteReplyContent(
  content: ReplyContent,
  chunk: UIMessageChunk,
): void {
  if (chunk.type === 'text-delta') {
    if (chunk.delta.trim()) content.hasText = true
  } else if (chunk.type === 'file' || chunk.type.startsWith('tool-')) {
    content.hasOther = true
  }
}

export function replyNotice(
  { hasText, hasOther }: ReplyContent,
  finishReason: string,
): string | undefined {
  if (finishReason === 'length') return LENGTH_LIMIT_NOTICE
  if (finishReason === 'content-filter' && !hasText) {
    return CONTENT_FILTER_NOTICE
  }
  if (finishReason === 'stop' && !hasText && !hasOther) {
    return EMPTY_REPLY_NOTICE
  }
  return undefined
}

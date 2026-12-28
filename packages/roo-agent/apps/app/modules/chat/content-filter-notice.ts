import type { UIMessage } from 'ai'

export const CONTENT_FILTER_NOTICE =
  'The server rejected the content being sent or generated. Try rephrasing and send it again.'

export const LENGTH_LIMIT_NOTICE =
  'The reply hit the model’s length limit and was cut off. Send “continue” to let it go on.'

export const EMPTY_REPLY_NOTICE =
  'The model returned an empty reply. Send your message again to retry.'

function hasVisibleText(message: UIMessage): boolean {
  return message.parts.some(
    (part) => part.type === 'text' && part.text.trim().length > 0,
  )
}

function hasReplyContent(message: UIMessage): boolean {
  return message.parts.some(
    (part) =>
      (part.type === 'text' && part.text.trim().length > 0) ||
      part.type === 'file' ||
      part.type === 'dynamic-tool' ||
      part.type.startsWith('tool-'),
  )
}

function withNoticePart(message: UIMessage, notice: string): UIMessage {
  return {
    ...message,
    parts: [...message.parts, { type: 'text', text: notice }],
  }
}

function withNotice(
  messages: UIMessage[],
  responseMessage: UIMessage,
  notice: string,
): UIMessage[] {
  const index = messages.findIndex(
    (message) => message.id === responseMessage.id,
  )
  const nextResponse = withNoticePart(responseMessage, notice)

  if (index === -1) {
    return [...messages, nextResponse]
  }

  const next = [...messages]
  next[index] = nextResponse
  return next
}

/** Adds a visible assistant notice when a provider filters an otherwise blank reply. */
export function addContentFilterNotice(
  messages: UIMessage[],
  responseMessage: UIMessage,
  finishReason?: string,
): UIMessage[] {
  if (finishReason !== 'content-filter' || hasVisibleText(responseMessage)) {
    return messages
  }

  return withNotice(messages, responseMessage, CONTENT_FILTER_NOTICE)
}

/**
 * Explains a cut-off or empty reply so it does not look like the reply simply
 * stopped, in addition to the content-filter notice.
 */
export function addReplyNotice(
  messages: UIMessage[],
  responseMessage: UIMessage,
  finishReason?: string,
): UIMessage[] {
  if (finishReason === 'content-filter') {
    return addContentFilterNotice(messages, responseMessage, finishReason)
  }
  if (finishReason === 'length') {
    return withNotice(messages, responseMessage, LENGTH_LIMIT_NOTICE)
  }
  if (finishReason === 'stop' && !hasReplyContent(responseMessage)) {
    return withNotice(messages, responseMessage, EMPTY_REPLY_NOTICE)
  }
  return messages
}

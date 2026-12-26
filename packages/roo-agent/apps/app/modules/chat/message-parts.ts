/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import type { UIMessage } from 'ai'

/**
 * The parts of a message that can be read. A saved chat can hold messages of
 * an older version, without `parts` or with entries in another shape.
 */
export function partsOf(message: Pick<UIMessage, 'parts'>): UIMessage['parts'] {
  if (!Array.isArray(message.parts)) return []
  return message.parts.filter((part) => {
    const { type, text } = (part ?? {}) as { type?: unknown; text?: unknown }
    if (type === 'text') return typeof text === 'string'
    return typeof type === 'string'
  })
}

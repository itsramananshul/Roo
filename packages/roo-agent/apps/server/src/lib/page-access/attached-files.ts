/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import type { BrowserOutputFileAccess } from '@roo/browser-mcp/output-file'

/**
 * The files a user attached to a chat. The browser hands their content over
 * without a path, so a file on disk is recognised by its content: whatever it
 * is called, the user has already given exactly this to the agent.
 *
 * A picture the composer made smaller before sending is not recognised; the
 * agent then asks before it uploads the original.
 */
const attached = new WeakMap<BrowserOutputFileAccess, Map<string, number>>()

export function rememberAttachedFile(
  chat: BrowserOutputFileAccess,
  bytes: Uint8Array,
): void {
  let files = attached.get(chat)
  if (!files) {
    files = new Map()
    attached.set(chat, files)
  }
  files.set(digest(bytes), bytes.byteLength)
}

export async function isAttachedFile(
  chat: BrowserOutputFileAccess | undefined,
  path: string,
): Promise<boolean> {
  const files = chat && attached.get(chat)
  if (!files) return false
  try {
    const info = await stat(path)
    // Only a file of the right size is worth reading.
    if (!info.isFile() || ![...files.values()].includes(info.size)) return false
    return files.has(digest(await readFile(path)))
  } catch {
    return false
  }
}

function digest(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

import type { FileUIPart } from 'ai'
import { type StagedAttachment, toFilePart } from '@/lib/attachments'

const MAX_AGE_MS = 30_000

interface PendingHomeMessage {
  token: string
  text: string
  files: FileUIPart[]
  createdAt: number
}

let pending: PendingHomeMessage | null = null
let expiration: ReturnType<typeof setTimeout> | null = null

export function stagePendingHomeMessage(input: {
  text: string
  attachments: StagedAttachment[]
}): string {
  clearPending()
  const token = crypto.randomUUID()
  pending = {
    token,
    text: input.text,
    files: input.attachments.map(toFilePart),
    createdAt: Date.now(),
  }
  expiration = setTimeout(clearPending, MAX_AGE_MS)
  return token
}

export function consumePendingHomeMessage(
  token: string | null,
): Omit<PendingHomeMessage, 'token' | 'createdAt'> | null {
  if (!pending || pending.token !== token) return null
  const message = pending
  clearPending()
  if (Date.now() - message.createdAt > MAX_AGE_MS) return null
  return { text: message.text, files: message.files }
}

function clearPending(): void {
  pending = null
  if (expiration) clearTimeout(expiration)
  expiration = null
}

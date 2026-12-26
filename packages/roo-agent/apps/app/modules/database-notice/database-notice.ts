import type { DatabaseNotice } from '@roo/shared/types/database-notice'

async function request(
  baseUrl: string,
  path: string,
  init?: RequestInit,
): Promise<DatabaseNotice | null> {
  const response = await fetch(`${baseUrl}/database-notice${path}`, {
    cache: 'no-store',
    ...init,
  })
  if (!response.ok) {
    throw new Error(`Database notice request failed (${response.status})`)
  }
  return ((await response.json()) as { notice: DatabaseNotice | null }).notice
}

export function fetchDatabaseNotice(baseUrl: string) {
  return request(baseUrl, '')
}

/** The user closed the message; it is not shown again anywhere. */
export function dismissDatabaseNotice(baseUrl: string, id: string) {
  return request(baseUrl, `/${encodeURIComponent(id)}`, { method: 'DELETE' })
}

/** What happened and how many chats are still there, in plain words. */
export function describeDatabaseNotice(notice: DatabaseNotice): string {
  const { chats, cutShort, complete } = notice
  const sentences = [
    chats === 0
      ? 'Roo started with a new file. No chats could be read from the old one.'
      : `Roo started with a new file and brought over ${countOf(chats)}.`,
  ]
  if (cutShort > 0) {
    sentences.push(
      cutShort === 1
        ? '1 of them is missing some messages.'
        : `${cutShort} of them are missing some messages.`,
    )
  }
  if (!complete && chats > 0) {
    sentences.push(
      cutShort > 0
        ? 'Other things may be missing too.'
        : 'Some things may be missing.',
    )
  }
  return sentences.join(' ')
}

function countOf(chats: number): string {
  return chats === 1 ? '1 chat' : `${chats} chats`
}

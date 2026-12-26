import type {
  DatabaseNotice,
  ReplacedDatabaseNotice,
} from '@roo/shared/types/database-notice'

export const DATABASE_NOTICE_QUERY_KEYS = {
  all: ['database-notice'] as const,
  notice: (baseUrl: string) => ['database-notice', baseUrl] as const,
}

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

/** The words of a message, above the place of the kept file. */
export function describeDatabaseNotice(notice: DatabaseNotice): {
  title: string
  text: string
  keptLabel: string
} {
  return notice.kind === 'chat'
    ? {
        title: 'Part of a chat was damaged',
        text: "Some messages can't be shown.",
        keptLabel: 'The old text is kept here:',
      }
    : {
        title: "Roo's saved data was damaged",
        text: describeReplacement(notice),
        keptLabel: 'The old file is kept here:',
      }
}

/** What happened and how many chats are still there. */
function describeReplacement(notice: ReplacedDatabaseNotice): string {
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

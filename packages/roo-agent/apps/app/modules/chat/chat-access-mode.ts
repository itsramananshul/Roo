import { storage } from '@wxt-dev/storage'
import { type ChatAccessMode, parseAccessMode } from './chat-types'

/**
 * What the user picked in the access mode menu, on any surface. A chat keeps
 * its own mode on the server; this only decides the mode of a chat that has
 * none there.
 */
export interface AccessModePreference {
  /** The latest pick: new chats start in it. */
  last?: ChatAccessMode
  /** The latest pick that was not Full access. */
  stricter?: ChatAccessMode
  /** Changes with every save, so other windows notice one of the same mode. */
  at?: number
}

// Extension-wide, so the side panel, new tab and every window share it.
const store = storage.defineItem<AccessModePreference>('local:chatAccessMode', {
  fallback: {},
})

function sanitize(value: unknown): AccessModePreference {
  if (typeof value !== 'object' || value === null) return {}
  const { last, stricter, at } = value as Record<string, unknown>
  return {
    last: parseAccessMode(last as string),
    stricter: parseAccessMode(stricter as string),
    at: typeof at === 'number' ? at : undefined,
  }
}

export function withPick(
  preference: AccessModePreference,
  mode: ChatAccessMode,
): AccessModePreference {
  return {
    last: mode,
    stricter: mode === 'full' ? preference.stricter : mode,
    at: Math.max(Date.now(), (preference.at ?? 0) + 1),
  }
}

/** Full access is the product default for someone who never picked a mode. */
export function newChatMode(preference: AccessModePreference): ChatAccessMode {
  return preference.last ?? 'full'
}

/**
 * For a chat with messages whose own mode is missing (saved by an older
 * version) or unreadable: never wider than a stricter mode picked before.
 */
export function unknownChatMode(
  preference: AccessModePreference,
): ChatAccessMode {
  return preference.stricter ?? newChatMode(preference)
}

const STRICTEST_FIRST: ChatAccessMode[] = ['manual', 'auto', 'full']

export function stricterMode(
  one: ChatAccessMode,
  other: ChatAccessMode,
): ChatAccessMode {
  return STRICTEST_FIRST.indexOf(one) < STRICTEST_FIRST.indexOf(other)
    ? one
    : other
}

export async function readAccessModePreference(): Promise<AccessModePreference> {
  return sanitize(await store.getValue())
}

export async function saveAccessModePreference(
  preference: AccessModePreference,
): Promise<void> {
  await store.setValue(preference)
}

export function watchAccessModePreference(
  onChange: (preference: AccessModePreference) => void,
): () => void {
  return store.watch((value) => onChange(sanitize(value)))
}

/** The panel must not wait forever for a server that does not answer. */
const REQUEST_TIMEOUT_MS = 5_000

const accessModeUrl = (serverUrl: string, conversationId: string) =>
  `${serverUrl}/chat/${encodeURIComponent(conversationId)}/access-mode`

/**
 * The mode the server runs a chat in: null when the chat has none saved,
 * undefined when the server does not know the chat (yet).
 */
export async function fetchAccessMode(
  serverUrl: string,
  conversationId: string,
  limit = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
): Promise<ChatAccessMode | null | undefined> {
  const response = await fetch(accessModeUrl(serverUrl, conversationId), {
    signal: limit,
  })
  if (!response.ok) throw new Error(`Access mode failed (${response.status})`)
  const { accessMode, known } = (await response.json()) as {
    accessMode?: string
    known?: boolean
  }
  if (known === false) return undefined
  return parseAccessMode(accessMode) ?? null
}

/** False when the server does not know the chat (yet). */
export async function putAccessMode(
  serverUrl: string,
  conversationId: string,
  accessMode: ChatAccessMode,
  limit = AbortSignal.timeout(REQUEST_TIMEOUT_MS),
): Promise<boolean> {
  const response = await fetch(accessModeUrl(serverUrl, conversationId), {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ accessMode }),
    // Survives the panel closing right after the pick.
    keepalive: true,
    signal: limit,
  })
  if (response.status === 404) return false
  if (!response.ok) throw new Error(`Access mode failed (${response.status})`)
  return true
}

/**
 * There is one chat mode: every turn answers questions and acts when the
 * request needs it. Actions and search hand-offs stored by older versions may
 * still carry this value; it is read and ignored, never written.
 *
 * @deprecated Do not branch on it.
 */
export type LegacyChatMode = 'chat' | 'agent'

/**
 * How much autonomy the next turn has. `manual` acts only on explicit orders,
 * `auto` keeps browser and MCP work autonomous while withholding filesystem
 * writes and the shell, and `full` leaves every tool on. Mirrors the server
 * schema `ChatAccessModeSchema`.
 */
export type ChatAccessMode = 'auto' | 'manual' | 'full'

/** Reads an access mode from untrusted input such as a URL; unknown is undefined. */
export function parseAccessMode(
  value: string | null | undefined,
): ChatAccessMode | undefined {
  return value === 'auto' || value === 'manual' || value === 'full'
    ? value
    : undefined
}

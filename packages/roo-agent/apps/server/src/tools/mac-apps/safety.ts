/**
 * Safety rules for `mac_apps`, kept pure so every refusal is unit-tested.
 *
 * - Off-limits apps: terminals (the agent already has a shell, and a terminal
 *   would bypass every rule here) and the password stores.
 * - Password fields (AXSecureTextField) are never typed into or set.
 */

export interface BlockedApp {
  bundleId: string
  name: string
  reason: string
}

const SHELL_REASON =
  'the agent already has a shell (sandbox_exec); driving a terminal would bypass its rules'
const SECRETS_REASON = 'it holds the user’s passwords and keys'

export const BLOCKED_APPS: readonly BlockedApp[] = [
  { bundleId: 'com.apple.Terminal', name: 'Terminal', reason: SHELL_REASON },
  { bundleId: 'com.googlecode.iterm2', name: 'iTerm', reason: SHELL_REASON },
  {
    bundleId: 'com.apple.keychainaccess',
    name: 'Keychain Access',
    reason: SECRETS_REASON,
  },
  {
    bundleId: 'com.apple.Passwords',
    name: 'Passwords',
    reason: SECRETS_REASON,
  },
]

const BLOCKED_NAMES = new Map<string, BlockedApp>([
  ...BLOCKED_APPS.map((app) => [app.name.toLowerCase(), app] as const),
  ['iterm2', BLOCKED_APPS[1] as BlockedApp],
  ['terminal.app', BLOCKED_APPS[0] as BlockedApp],
  ['iterm.app', BLOCKED_APPS[1] as BlockedApp],
  ['keychain access.app', BLOCKED_APPS[2] as BlockedApp],
  ['passwords.app', BLOCKED_APPS[3] as BlockedApp],
])

/** The off-limits entry for an app, by bundle id first, then by name or .app path. */
export function blockedApp(app: {
  bundleId?: string
  name?: string
}): BlockedApp | undefined {
  const bundleId = app.bundleId?.trim().toLowerCase()
  if (bundleId) {
    const byId = BLOCKED_APPS.find(
      (entry) => entry.bundleId.toLowerCase() === bundleId,
    )
    if (byId) return byId
  }
  const name = app.name?.trim().replace(/\/+$/, '').split('/').at(-1)
  return name ? BLOCKED_NAMES.get(name.toLowerCase()) : undefined
}

export function blockedAppMessage(entry: BlockedApp): string {
  return `Refused: mac_apps does not operate ${entry.name} (${entry.reason}). Nothing was done.`
}

export function isSecureField(element: { role?: string; subrole?: string }) {
  return (
    element.subrole === 'AXSecureTextField' ||
    element.role === 'AXSecureTextField'
  )
}

export const SECURE_FIELD_MESSAGE =
  'Refused: that is a password field (AXSecureTextField). mac_apps never types or sets passwords; ask the user to enter it themselves. Nothing was typed.'

/**
 * Typing stopped after a Tab or new line had moved the focus: `typed`
 * characters of `text` are on the screen already. Says how many, never which:
 * they may be a password.
 */
export function stoppedTypingMessage(
  text: string,
  typed: number,
  where: { blocked?: BlockedApp } | 'password-field',
): string {
  const key = text[typed - 1] === '\t' ? 'Tab' : 'new line'
  const reason =
    where === 'password-field'
      ? 'the focus is in a password field (AXSecureTextField). mac_apps never types or sets passwords; ask the user to enter it themselves.'
      : `${where.blocked?.name ?? 'an off-limits app'} is in front, and mac_apps does not operate it${where.blocked ? ` (${where.blocked.reason})` : ''}.`
  return `Stopped typing: after a ${key}, ${reason} The first ${typed} of ${text.length} characters, that ${key} included, were already typed; the rest was not. Do not type the first part again.`
}

/** URL schemes whose default handler is a terminal. */
const TERMINAL_SCHEMES = /^(ssh|telnet|x-man-page):/i

/**
 * A reason to refuse an `open` target before resolving its handler: terminal
 * URL schemes and shell-script documents that Terminal would run.
 */
export function refusedOpenTarget(target: string): string | undefined {
  const value = target.trim()
  if (TERMINAL_SCHEMES.test(value)) {
    return `Refused: ${value.split(':')[0]}: links open a terminal. Use sandbox_exec instead. Nothing was opened.`
  }
  if (/\.(command|tool|terminal)$/i.test(value)) {
    return 'Refused: that file runs in Terminal when opened. Use sandbox_exec instead. Nothing was opened.'
  }
  return undefined
}

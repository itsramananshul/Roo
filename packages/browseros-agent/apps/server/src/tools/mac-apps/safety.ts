/**
 * Safety rules for `mac_apps`, kept pure so every refusal is unit-tested.
 *
 * - Off-limits apps: terminals (the agent already has a shell, and a terminal
 *   would bypass every rule here) and the password stores.
 * - Password fields (AXSecureTextField) are never typed into or set.
 * - Destructive controls (Delete, Empty Trash, Erase, Uninstall, ...) need
 *   the user's own words in their latest message, or their approval.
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

export type DestructiveKind = 'empty-trash' | 'uninstall' | 'erase' | 'delete'

const DESTRUCTIVE_LABELS: ReadonlyArray<[DestructiveKind, RegExp]> = [
  ['empty-trash', /\bempty\s+(the\s+)?(trash|bin)\b/i],
  ['uninstall', /\buninstall/i],
  ['erase', /\b(erase|wipe|format)\b/i],
  [
    'delete',
    /\b(delete|remove|move\s+to\s+(the\s+)?(trash|bin)|put\s+in\s+(the\s+)?(trash|bin))\b/i,
  ],
]

/**
 * Content roles never count as destructive controls: a mail subject or a file
 * row named "Remove me" is not a Remove button.
 */
const CONTENT_ROLES = new Set([
  'AXRow',
  'AXCell',
  'AXOutlineRow',
  'AXStaticText',
  'AXHeading',
  'AXTextField',
  'AXTextArea',
  'AXImage',
  'AXWebArea',
])

/** Whether a control (button, menu item, link...) is destructive, and which kind. */
export function destructiveKind(
  label: string,
  role?: string,
): DestructiveKind | undefined {
  if (role && CONTENT_ROLES.has(role)) return undefined
  const text = label.replace(/\s+/g, ' ').trim()
  if (!text) return undefined
  for (const [kind, pattern] of DESTRUCTIVE_LABELS) {
    if (pattern.test(text)) return kind
  }
  return undefined
}

/** What the user must have said for each kind. */
const CONSENT_WORDS: Record<DestructiveKind, RegExp> = {
  'empty-trash':
    /\bempty(ing)?\b[^.?!\n]*\b(trash|bin)\b|\b(trash|bin)\b[^.?!\n]*\bempt/i,
  uninstall: /\b(uninstall\w*|remov\w*|delet\w*)\b/i,
  erase: /\b(eras\w*|wip(e|es|ed|ing)|format\w*)\b/i,
  delete:
    /\b(delet\w*|remov\w*|trash\w*|bin\b|get rid of|throw (it |them )?away|erase\w*)/i,
}

/** True when the user's own request names this kind of destructive action. */
export function userAskedFor(kind: DestructiveKind, userText: string): boolean {
  return CONSENT_WORDS[kind].test(userText)
}

const DESTRUCTIVE_NAMES: Record<DestructiveKind, string> = {
  'empty-trash': 'empty the Trash',
  uninstall: 'uninstall',
  erase: 'erase',
  delete: 'delete',
}

export function destructiveRefusal(kind: DestructiveKind, label: string) {
  return `Refused: ${JSON.stringify(label)} would ${DESTRUCTIVE_NAMES[kind]}, and the user's latest message did not ask for that. Ask the user first (ask_user); press it only after they explicitly say so. Nothing was done.`
}

/**
 * The text of the latest user message among AI SDK model messages, with the
 * browser-context wrapper removed: only the <USER_QUERY> body counts (page
 * text is stripped of that tag before it reaches the prompt), so a web page
 * cannot supply consent.
 */
export function latestUserRequest(messages: readonly unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i] as { role?: string; content?: unknown }
    if (message?.role !== 'user') continue
    const text =
      typeof message.content === 'string'
        ? message.content
        : Array.isArray(message.content)
          ? message.content
              .map((part) =>
                part && (part as { type?: string }).type === 'text'
                  ? String((part as { text?: unknown }).text ?? '')
                  : '',
              )
              .join('\n')
          : ''
    const queries = [...text.matchAll(/<USER_QUERY>([\s\S]*?)<\/USER_QUERY>/g)]
    if (queries.length) return (queries.at(-1)?.[1] ?? '').trim()
    return text
      .replace(
        /<(selected_text|page_context|memory|site_knowledge|browser_context)[^>]*>[\s\S]*?<\/\1>/gi,
        '',
      )
      .trim()
  }
  return ''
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

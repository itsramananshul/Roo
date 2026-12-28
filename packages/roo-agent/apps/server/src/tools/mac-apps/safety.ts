/**
 * Safety rules for `mac_apps`, kept pure so every refusal is unit-tested.
 *
 * - Off-limits apps: terminals (the agent already has a shell, and a terminal
 *   would bypass every rule here) and the password stores.
 * - Password fields (AXSecureTextField) are never typed into or set.
 * - Destructive controls (Delete, Empty Trash, Erase, Uninstall, ...) need
 *   the user's own words in their latest message, or their approval.
 */

import type { ModelMessage } from 'ai'
import { isToolResultMediaMessage } from '../../agent/message-normalization'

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

export type DestructiveKind = 'empty-trash' | 'uninstall' | 'erase' | 'delete'

const DESTRUCTIVE_LABELS: ReadonlyArray<[DestructiveKind, RegExp]> = [
  [
    'empty-trash',
    /(?:^|[^\p{L}\p{N}])(?:empty\s+(?:the\s+)?(?:trash|bin)|papierkorb\s+(?:entleeren|leeren)|m[üu]lleimer\s+leeren|(?:entleeren|leeren)\s+.*papierkorb|vider\s+la\s+corbeille|vaciar\s+la\s+(?:papelera|basura)|svuota(?:re)?\s+(?:il\s+)?cestino|esvaziar\s+(?:a\s+)?lixeira|prullenbak\s+(?:legen|leegmaken)|очистить\s+корзину|очистка\s+корзины)(?=$|[^\p{L}\p{N}])|ゴミ箱を(?:空にする|空ける)|清空(?:废纸篓|回收站)|휴지통\s*비우기/iu,
  ],
  [
    'uninstall',
    /(?:^|[^\p{L}\p{N}])(?:uninstall|deinstallieren|d[ée]sinstaller|desinstalar|disinstalla|удалить)(?=$|[^\p{L}\p{N}])|アンインストール|卸载|卸載/iu,
  ],
  [
    'erase',
    /(?:^|[^\p{L}\p{N}])(?:erase|wipe|effacer|borrar|cancella(?:re)?|apagar|стереть)(?=$|[^\p{L}\p{N}])|抹掉|清除|消去|지우기/iu,
  ],
  [
    'delete',
    /(?:^|[^\p{L}\p{N}])(?:delete|remove|move\s+to\s+(?:the\s+)?(?:trash|bin)|put\s+in\s+(?:the\s+)?(?:trash|bin)|l[öo]schen|entfernen|in\s+den\s+papierkorb\s+(?:legen|verschieben|werfen)|supprimer|(?:mettre|placer)\s+(?:à|a|dans)\s+la\s+corbeille|eliminar|elimina(?:re)?|mover\s+a\s+la\s+(?:papelera|basura)|enviar\s+a\s+la\s+(?:papelera|basura)|rimuovi|rimuovere|sposta(?:re)?\s+nel\s+cestino|excluir|remover|mover\s+para\s+(?:a\s+)?lixeira|verwijder(?:en)?|удалить|переместить\s+в\s+корзину)(?=$|[^\p{L}\p{N}])|削除|ゴミ箱(?:に|へ)(?:入れる|移動)|移除|删除|移到(?:废纸篓|回收站)|삭제|휴지통으로\s*이동/iu,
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

/**
 * What the user must have said for each kind. Past forms ("find my recently
 * deleted photo") describe something and ask for nothing, so they don't count.
 */
const CONSENT_WORDS: Record<DestructiveKind, RegExp> = {
  'empty-trash':
    /\bempty(ing)?\b[^.?!\n]*\b(trash|bin)\b|\b(trash|bin)\b[^.?!\n]*\bempty(ing)?\b/i,
  uninstall: /\b(uninstall(s|ing)?|remov(e|es|ing|al)|delet(e|es|ing|ion))\b/i,
  erase: /\b(eras(e|es|ing)|wip(e|es|ing))\b/i,
  delete:
    /\b(delet(e|es|ing|ion)|remov(e|es|ing|al)|trash(ing)?|bin|get rid of|throw (it |them )?away|eras(e|es|ing))\b/i,
}

const NEGATION =
  /\b(not|never|no(?!\s+longer)|none|nothing|neither|nor|without|cannot|avoid(ing)?|refrain|stop|instead of|rather than|(do|does|did|is|are|was|ca|wo|must|should|would|could)n['’]?t)\b/i

/** "without asking me" says how to do it; it does not take the request back. */
const WITHOUT_ASKING =
  /\b(without|no need to|do\s+not|don['’]?t)\s+(ask|confirm|prompt)(ing)?\b/gi

/** Sentences; the items of a bullet list stay with the line above them. */
const SENTENCE_END = /(?<=[.!?])(?<!\b\d+\.)\s+|\n(?!\s*(?:[-*•]|\d+[.)]))/

/**
 * True when the user's own request names this kind of destructive action. A
 * sentence that names it next to a "don't" or "never" makes the whole request
 * unclear, and an unclear request is no consent: the user gets asked.
 */
export function userAskedFor(kind: DestructiveKind, userText: string): boolean {
  const naming = userText
    .replace(WITHOUT_ASKING, '')
    .split(SENTENCE_END)
    .filter((sentence) => CONSENT_WORDS[kind].test(sentence))
  return (
    naming.length > 0 && !naming.some((sentence) => NEGATION.test(sentence))
  )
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
    if (isToolResultMediaMessage(message as ModelMessage)) continue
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

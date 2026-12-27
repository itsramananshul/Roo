/**
 * Deterministic natural-language element ranking for the `find` tool.
 *
 * No model call: the query and each snapshot control are tokenised, common
 * multi-word phrases collapse to one token ("sign in" → login), tokens map to
 * synonym groups ("basket" ~ "cart"), and role words in the query ("button",
 * "field") become a role preference instead of text to match.
 */

import {
  type ExactName,
  exactName,
  type NameForm,
  nameForms,
} from './find-exact-name'

export interface FindAttributes {
  placeholder?: string
  title?: string
  ariaLabel?: string
  alt?: string
  testId?: string
  id?: string
  nameAttr?: string
  type?: string
  href?: string
}

export interface FindCandidate {
  ref: string
  role: string
  name: string
  value?: string
  states?: string[]
  /** Named ancestors (nearest first) and the closest preceding heading. */
  context?: string[]
  attributes?: FindAttributes
  /** Icon the control shows ("search", "trash"), from snapshot control hints. */
  icon?: string
  /** Native element tag name, e.g. "SELECT", "INPUT", "TEXTAREA". */
  tag?: string
  /** Document order, used to break ties. */
  order: number
}

export interface ScoredCandidate extends FindCandidate {
  score: number
  /** Query tokens this candidate matched, for the agent to judge the hit. */
  matched: string[]
}

export interface SuggestedAction {
  tool: 'act'
  args: Record<string, string | number>
}

const PHRASES: Array<[RegExp, string]> = [
  [/\b(?:log|sign)[\s-]?(?:in|on)\b|\blogon\b/g, 'login'],
  [/\b(?:log|sign)[\s-]?(?:out|off)\b/g, 'logout'],
  [/\bsign[\s-]?up\b|\bcreate (?:an )?account\b|\bjoin now\b/g, 'signup'],
  [/\bcheck[\s-]out\b/g, 'checkout'],
  [/\bshopping (?:cart|bag|basket)\b/g, 'cart'],
  [/\bemail address\b|\be mail(?: address)?\b/g, 'email'],
  [/\buser[\s-]name\b/g, 'username'],
  [/\b(?:zip|postal|post) ?code\b/g, 'zip'],
  [/\b(?:phone|mobile|telephone|cell) (?:number|no)\b/g, 'phone'],
  [/\b(?:first|given) name\b|\bforename\b/g, 'firstname'],
  [/\b(?:last|family) name\b|\bsurname\b/g, 'lastname'],
  [/\bgo back\b/g, 'back'],
  [/\bgot it\b/g, 'gotit'],
  [/\bmy account\b/g, 'account'],
]

/** Synonym groups; the first word is the group's canonical form. */
const SYNONYM_GROUPS: string[][] = [
  ['login', 'signin', 'logon'],
  ['logout', 'signout', 'logoff'],
  ['signup', 'register', 'registration', 'join', 'enroll', 'enrol'],
  ['cart', 'basket', 'bag', 'trolley'],
  ['search', 'find', 'lookup', 'query', 'magnifier', 'magnifying'],
  ['submit', 'send', 'go', 'continue', 'proceed', 'confirm', 'ok', 'apply'],
  ['next', 'forward'],
  ['back', 'previous', 'prev', 'return'],
  ['close', 'dismiss', 'x', 'cancel', 'exit'],
  ['menu', 'hamburger', 'navigation', 'nav', 'drawer'],
  ['settings', 'setting', 'preferences', 'prefs', 'gear', 'cog', 'config'],
  ['account', 'profile', 'avatar', 'user', 'me'],
  ['delete', 'remove', 'trash', 'bin', 'discard', 'erase'],
  ['edit', 'modify', 'change', 'pencil', 'rename'],
  ['add', 'plus', 'new', 'create', 'insert'],
  ['checkout', 'pay', 'payment', 'purchase', 'buy'],
  ['email', 'mail'],
  ['password', 'passcode', 'pwd', 'passphrase'],
  ['username', 'userid', 'handle'],
  ['phone', 'mobile', 'cell', 'tel', 'telephone'],
  ['home', 'homepage', 'start'],
  ['help', 'support', 'faq', 'assistance'],
  ['download', 'export'],
  ['upload', 'attach', 'import', 'browse'],
  ['like', 'favorite', 'favourite', 'heart', 'love'],
  ['message', 'messages', 'chat', 'comment', 'reply', 'inbox'],
  ['notifications', 'notification', 'bell', 'alerts', 'alert'],
  ['filter', 'filters', 'refine'],
  ['more', 'overflow', 'ellipsis', 'kebab', 'dots'],
  ['accept', 'agree', 'allow', 'consent', 'gotit'],
  ['reject', 'decline', 'deny', 'refuse'],
  ['quantity', 'qty'],
  ['zip', 'postcode', 'postal'],
  ['save', 'store', 'keep'],
]

const ROLE_WORDS: Record<string, readonly string[]> = {
  button: ['button'],
  buttons: ['button'],
  btn: ['button'],
  link: ['link'],
  links: ['link'],
  hyperlink: ['link'],
  field: ['textbox', 'searchbox', 'combobox', 'spinbutton', 'textarea'],
  input: ['textbox', 'searchbox', 'combobox', 'spinbutton', 'textarea'],
  box: ['textbox', 'searchbox', 'combobox', 'textarea', 'checkbox'],
  textbox: ['textbox', 'searchbox', 'textarea'],
  textfield: ['textbox', 'searchbox', 'textarea'],
  bar: ['textbox', 'searchbox', 'combobox'],
  checkbox: ['checkbox'],
  tickbox: ['checkbox'],
  toggle: ['switch', 'checkbox', 'button'],
  switch: ['switch', 'checkbox'],
  radio: ['radio'],
  dropdown: ['combobox', 'listbox', 'button'],
  select: ['combobox', 'listbox'],
  combobox: ['combobox'],
  picker: ['combobox', 'listbox', 'button'],
  tab: ['tab'],
  option: ['option'],
  slider: ['slider'],
  menuitem: ['menuitem', 'menuitemcheckbox', 'menuitemradio'],
}

const STOPWORDS = new Set([
  'the',
  'a',
  'an',
  'to',
  'on',
  'in',
  'of',
  'for',
  'with',
  'my',
  'your',
  'this',
  'that',
  'at',
  'by',
  'and',
  'or',
  'page',
  'element',
  'please',
  'there',
  'its',
  'it',
  'is',
])

/** Leading verbs that describe the agent's intent, not the target. */
const LEADING_VERBS = new Set([
  'click',
  'tap',
  'press',
  'hit',
  'find',
  'locate',
  'where',
  'show',
  'get',
  'use',
])

/** Words before the target that are not part of its name, unless it says so. */
const POINTING_WORDS = new Set([
  'the',
  'a',
  'an',
  'this',
  'that',
  'my',
  'your',
  'on',
  'please',
])

const EDITABLE_ROLES = new Set([
  'textbox',
  'searchbox',
  'textarea',
  'spinbutton',
])
const CHECKABLE_ROLES = new Set(['checkbox', 'switch', 'menuitemcheckbox'])

const GROUP_OF = new Map<string, number>()
SYNONYM_GROUPS.forEach((group, index) => {
  for (const word of group) if (!GROUP_OF.has(word)) GROUP_OF.set(word, index)
})

/** Lower-cases, strips accents, splits camelCase, and collapses known phrases. */
export function normalizeText(text: string): string {
  let out = text
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[×✕✖]/g, ' x ')
  out = out.replace(/[_-]+/g, ' ')
  for (const [pattern, replacement] of PHRASES) {
    out = out.replace(pattern, replacement)
  }
  return out.replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim()
}

export function tokenize(text: string): string[] {
  const normalized = normalizeText(text)
  return normalized ? normalized.split(' ') : []
}

/** Tokens of a text on the page, with "PayPal" as pay, pal and paypal. */
function tokenizeBothWays(text: string): string[] {
  return [...new Set([...tokenize(text), ...tokenize(text.toLowerCase())])]
}

function groupOf(token: string): number | undefined {
  const direct = GROUP_OF.get(token)
  if (direct !== undefined) return direct
  if (token.length > 3 && token.endsWith('s')) {
    return GROUP_OF.get(token.slice(0, -1))
  }
  return undefined
}

export interface ParsedQuery {
  tokens: string[]
  roles?: Set<string>
  phrase: string
  /** What was left out, when nothing else remains: the only words to go by. */
  leftOut: string[]
  /** The names the query can mean, before any word was dropped. */
  names: NameForm[]
}

/** Splits a query into content tokens and an optional role preference. */
export function parseQuery(query: string): ParsedQuery {
  const raw = tokenize(query)
  while (raw.length > 1 && LEADING_VERBS.has(raw[0] as string)) raw.shift()
  let roles: Set<string> | undefined
  const tokens: string[] = []
  const smallWords: string[] = []
  const roleWords: string[] = []
  for (const token of raw) {
    const roleSet = ROLE_WORDS[token]
    if (roleSet) {
      roles ??= new Set()
      for (const role of roleSet) roles.add(role)
      roleWords.push(token)
      continue
    }
    if (STOPWORDS.has(token)) {
      if (!POINTING_WORDS.has(token)) smallWords.push(token)
      continue
    }
    tokens.push(token)
  }
  // "search box": "search" is content and "box" a role word. A query made only
  // of role words ("checkbox") lists that kind of control first.
  const leftOut = smallWords.length > 0 ? smallWords : roleWords
  const names = nameForms(query, {
    normalize: normalizeText,
    isLeadIn: (word) => LEADING_VERBS.has(word) || POINTING_WORDS.has(word),
    isRoleWord: (word) => Object.hasOwn(ROLE_WORDS, word),
  })
  return {
    tokens,
    roles,
    phrase: tokens.join(' '),
    leftOut: tokens.length > 0 ? [] : leftOut,
    names,
  }
}

const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u

function longEnough(text: string, min: number): boolean {
  return text.length >= min || (text.length >= 2 && CJK.test(text))
}

function tokenMatch(query: string, token: string): number {
  if (query === token) return 1
  const qg = groupOf(query)
  if (qg !== undefined && qg === groupOf(token)) return 0.85
  if (longEnough(query, 3) && longEnough(token, 3)) {
    if (token.startsWith(query) || query.startsWith(token)) return 0.6
    if (longEnough(query, 4) && token.includes(query)) return 0.5
  }
  if (query.length >= 5 && token.length >= 5 && withinOneEdit(query, token)) {
    return 0.5
  }
  return 0
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false
  let i = 0
  let j = 0
  let edits = 0
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      i++
      j++
      continue
    }
    if (++edits > 1) return false
    if (a.length > b.length) i++
    else if (b.length > a.length) j++
    else {
      i++
      j++
    }
  }
  return edits + (a.length - i) + (b.length - j) <= 1
}

interface Field {
  tokens: string[]
  weight: number
}

function fieldsOf(candidate: FindCandidate): Field[] {
  const attrs = candidate.attributes ?? {}
  const field = (texts: Array<string | undefined>, weight: number): Field => ({
    tokens: texts.flatMap((text) => (text ? tokenizeBothWays(text) : [])),
    weight,
  })
  return [
    field([candidate.name], 1),
    field(
      [
        attrs.ariaLabel,
        attrs.placeholder,
        attrs.title,
        attrs.alt,
        candidate.icon,
      ],
      0.9,
    ),
    field([attrs.testId, attrs.id, attrs.nameAttr, attrs.type], 0.6),
    field([candidate.value], 0.4),
    field([hrefPath(attrs.href)], 0.3),
    field(candidate.context ?? [], 0.35),
  ]
}

function hrefPath(href: string | undefined): string | undefined {
  if (!href) return undefined
  try {
    return new URL(href, 'https://x.invalid').pathname
  } catch {
    return href
  }
}

/** How much of the query's content the candidate's texts cover. */
function coverageOf(
  query: ParsedQuery,
  candidate: FindCandidate,
): { coverage: number; matched: string[] } {
  const fields = fieldsOf(candidate)
  const matched: string[] = []
  let coverage = 0
  for (const token of query.tokens) {
    let best = 0
    for (const field of fields) {
      for (const candidateToken of field.tokens) {
        const value = tokenMatch(token, candidateToken) * field.weight
        if (value > best) best = value
      }
    }
    if (best > 0) matched.push(token)
    coverage += best
  }
  return { coverage, matched }
}

/** Above every other score, unless a role word had to go to get the name. */
function exactNameScore(exact: ExactName, roleMatches?: boolean): number {
  if (exact.roleWordRemoved) return roleMatches ? 15.5 : 11.5
  return (exact.literal ? 15 : 14) + exact.words
}

/** Scores one candidate against a parsed query; 0 means no match. */
export function scoreCandidate(
  query: ParsedQuery,
  candidate: FindCandidate,
): { score: number; matched: string[] } {
  const { coverage, matched } = coverageOf(query, candidate)
  const roleMatches = query.roles?.has(candidate.role)
  const name = normalizeText(candidate.name)
  let score = 0
  if (query.tokens.length === 0) {
    const nameTokens = tokenize(candidate.name)
    const named =
      query.leftOut.length > 0 &&
      query.leftOut.every((word) => nameTokens.includes(word))
    if (named) matched.push(...query.leftOut)
    if (roleMatches) score = named ? 8 : 5
    else if (named) score = 4
  } else if (coverage > 0) {
    score = (10 * coverage) / query.tokens.length
    if (name && name === query.phrase) score += 3
    else if (name && query.phrase.length >= 3 && name.includes(query.phrase)) {
      score += 1.5
    }
    if (query.roles) score += roleMatches ? 2 : -1.5
  }
  const exact = exactName(query.names, candidate.name, name)
  if (exact) {
    score = Math.max(score, exactNameScore(exact, roleMatches))
    if (matched.length === 0) matched.push(name || candidate.name)
  }
  if (score === 0) return { score, matched }
  if (candidate.states?.includes('disabled')) score -= 1
  return { score: Math.round(score * 100) / 100, matched }
}

/** Ranks candidates for a natural-language query; deterministic for equal input. */
export function rankCandidates(
  query: string,
  candidates: readonly FindCandidate[],
  limit: number,
): ScoredCandidate[] {
  const parsed = parseQuery(query)
  // The page may write "Paypal" where the query says "PayPal".
  const unsplit = parseQuery(query.toLowerCase())
  return candidates
    .map((candidate) => {
      const split = scoreCandidate(parsed, candidate)
      const whole = scoreCandidate(unsplit, candidate)
      return { ...candidate, ...(whole.score > split.score ? whole : split) }
    })
    .filter((candidate) => candidate.score > 0)
    .sort((a, b) => b.score - a.score || a.order - b.order)
    .slice(0, limit)
}

/** The `act` call most likely wanted for this control. */
export function suggestAction(
  candidate: Pick<FindCandidate, 'ref' | 'role' | 'states' | 'tag'>,
  page: number,
): SuggestedAction {
  const { ref, role } = candidate
  if (EDITABLE_ROLES.has(role)) {
    return { tool: 'act', args: { page, kind: 'fill', ref, value: '<text>' } }
  }
  if (role === 'combobox' || role === 'listbox') {
    const tag = candidate.tag?.toUpperCase()
    if (tag === 'INPUT' || tag === 'TEXTAREA') {
      return {
        tool: 'act',
        args: { page, kind: 'fill', ref, value: '<text>' },
      }
    }
    return {
      tool: 'act',
      args: { page, kind: 'select', ref, value: '<option>' },
    }
  }
  if (CHECKABLE_ROLES.has(role)) {
    const checked = candidate.states?.includes('checked')
    return {
      tool: 'act',
      args: { page, kind: checked ? 'uncheck' : 'check', ref },
    }
  }
  return { tool: 'act', args: { page, kind: 'click', ref } }
}

export interface SnapshotRefLine {
  ref: string
  role: string
  name: string
  states: string[]
  value?: string
  context: string[]
  order: number
}

const LINE_PATTERN = /^(\s*)- (\S+)(?: ("(?:[^"\\]|\\.)*"))?(.*)$/
const MAX_CONTEXT = 3

/**
 * Parses rendered snapshot text into per-ref details: states, value, and the
 * names of enclosing nodes plus the closest preceding heading.
 */
export function parseSnapshotRefs(text: string): Map<string, SnapshotRefLine> {
  const out = new Map<string, SnapshotRefLine>()
  const stack: Array<{ depth: number; label: string }> = []
  let lastHeading: string | undefined
  let order = 0
  for (const line of text.split('\n')) {
    const match = LINE_PATTERN.exec(line)
    if (!match) continue
    const depth = (match[1] ?? '').length / 2
    const role = match[2] ?? ''
    const name = decodeName(match[3])
    const rawRest = match[4] ?? ''
    const valueMatch = /: ("(?:[^"\\]|\\.)*")$/.exec(rawRest)
    // The field's value can contain [word] text; keep it out of state parsing.
    const rest = valueMatch ? rawRest.slice(0, -valueMatch[0].length) : rawRest
    while (stack.length > 0 && (stack.at(-1)?.depth ?? -1) >= depth) {
      stack.pop()
    }
    const ref = /\[ref=(e\d+)\]/.exec(rest)?.[1]
    if (ref) {
      const states = [...rest.matchAll(/\[([a-z]+(?:=[^\]]+)?)\]/g)]
        .map((m) => m[1] as string)
        .filter(
          (state) =>
            !state.startsWith('ref=') &&
            !state.startsWith('cursor=') &&
            !state.startsWith('hint='),
        )
      const context = stack
        .slice()
        .reverse()
        .map((item) => item.label)
        .slice(0, MAX_CONTEXT)
      if (lastHeading && !context.includes(lastHeading)) {
        context.push(lastHeading)
      }
      out.set(ref, {
        ref,
        role,
        name,
        states,
        ...(valueMatch && { value: decodeName(valueMatch[1]) }),
        context,
        order: order++,
      })
    }
    if (role === 'heading' && name) lastHeading = name
    if (name) stack.push({ depth, label: name })
  }
  return out
}

function decodeName(quoted: string | undefined): string {
  if (!quoted) return ''
  try {
    return JSON.parse(quoted) as string
  } catch {
    return quoted.slice(1, -1)
  }
}

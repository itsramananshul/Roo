/**
 * Option matching and refusal codes for `act kind=select` (select-widget.ts
 * drives the page; this part is pure, so it is unit-tested on its own).
 */

export type SelectRefusalCode =
  | 'option_not_found'
  | 'ambiguous'
  | 'not_editable'
  | 'malformed_value'

export type SelectOutcome =
  | {
      ok: true
      selected: string
      via: 'native' | 'widget'
      /** The labels the control offered. */
      labels?: string[]
      /** What the control shows afterwards, when that says something. */
      note?: string
    }
  | {
      ok: false
      code: SelectRefusalCode
      message: string
      options?: string[]
      /** The number of options the control offered, when more than listed. */
      optionsTotal?: number
      matches?: string[]
    }

export interface SelectChoice {
  label: string
  value?: string
  disabled?: boolean
  hidden?: boolean
  group?: string
}

/** Bounds on reading a widget's options: enough for real pickers, never a flood. */
const MAX_LISTED_OPTIONS = 50
const MAX_VALUE_CHARS = 500

/** Validates a requested option value before touching the page. */
export function checkSelectValue(value: string): SelectOutcome | null {
  if (!value.trim()) {
    return refusal('malformed_value', 'act select: value is empty.')
  }
  if (value.length > MAX_VALUE_CHARS || /[\r\n]/.test(value)) {
    return refusal(
      'malformed_value',
      'act select: value must be one option label or value on a single line.',
    )
  }
  return null
}

const normalize = (text: string) =>
  text.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * Picks the option for `value`: an exact value or label first, then a
 * case/whitespace-insensitive label, then a unique label containing it as
 * whole words ("States" is in "United States", "Oman" is not in "Romania").
 * Two or more equally good matches are ambiguous rather than "the first one".
 */
export function matchOption(
  options: readonly SelectChoice[],
  value: string,
):
  | { kind: 'match'; index: number }
  | { kind: 'none' }
  | { kind: 'ambiguous'; indexes: number[] } {
  const tiers: Array<(option: SelectChoice) => boolean> = [
    (option) => option.label === value,
    (option) => option.value === value,
    (option) => normalize(option.label) === normalize(value),
    (option) => hasWords(normalize(option.label), normalize(value)),
  ]
  const visible = options
    .map((option, index) => ({ option, index }))
    .filter(({ option }) => !option.hidden)
  for (const tier of tiers) {
    const found = visible.filter(({ option }) => tier(option))
    if (found.length === 0) continue
    const enabled = found.filter(({ option }) => !option.disabled)
    const matches = enabled.length > 0 ? enabled : found
    if (matches.length === 1) {
      return { kind: 'match', index: matches[0]?.index ?? 0 }
    }
    // A list that repeats an entry is still one choice; different values or
    // groups are not.
    const first = matches[0]?.option
    if (first && matches.every(({ option }) => sameChoice(option, first))) {
      return { kind: 'match', index: matches[0]?.index ?? 0 }
    }
    return { kind: 'ambiguous', indexes: matches.map((match) => match.index) }
  }
  return { kind: 'none' }
}

function sameChoice(a: SelectChoice, b: SelectChoice): boolean {
  return (
    a.label === b.label &&
    a.value === b.value &&
    (a.group ?? '') === (b.group ?? '')
  )
}

/** Turns a match result into an outcome or the typed refusal for it. */
export function resolveChoice(
  options: readonly SelectChoice[],
  value: string,
  context: { partial?: boolean } = {},
): { index: number } | SelectOutcome {
  const match = matchOption(options, value)
  if (match.kind === 'none') {
    const message = context.partial
      ? `act select: no option matches "${value}". This list shows only some of its options; scroll the list or type to narrow it to bring more into view.`
      : `act select: no option matches "${value}".`
    return refusal('option_not_found', message, {
      options: listLabels(options),
      optionsTotal: shownOptions(options).length,
    })
  }
  if (match.kind === 'ambiguous') {
    const counts = new Map<string, number>()
    for (const i of match.indexes) {
      const label = options[i]?.label ?? ''
      counts.set(label, (counts.get(label) ?? 0) + 1)
    }
    const matches = match.indexes.map((i) => {
      const option = options[i]
      if (!option) return ''
      if ((counts.get(option.label) ?? 0) < 2) return option.label
      const extra: string[] = []
      if (option.group) extra.push(option.group)
      if (option.value !== undefined) extra.push(`value "${option.value}"`)
      return extra.length
        ? `${option.label} (${extra.join(', ')})`
        : option.label
    })
    return refusal(
      'ambiguous',
      `act select: "${value}" matches ${match.indexes.length} options; pass the exact label or value.`,
      {
        matches,
        options: listLabels(options),
        optionsTotal: shownOptions(options).length,
      },
    )
  }
  const chosen = options[match.index]
  if (chosen?.disabled) {
    return refusal(
      'not_editable',
      `act select: option "${chosen.label}" is disabled.`,
    )
  }
  return { index: match.index }
}

/** What a control shows, as read from the page. */
export type ShownChoice =
  /** A native select: the labels of its selected options. */
  | { labels: string[] }
  /** Anything else: its own text, and the text beside its input. */
  | { text: string; near: string }

/** Whether a control shows something, but not the choice: maybe not yet. */
export function showsAnother(
  selected: string,
  before: ShownChoice | undefined,
  after: ShownChoice | undefined,
): boolean {
  if (!after) return false
  if ('labels' in after) return !after.labels.includes(selected)
  const oldNear = before && 'text' in before ? before.near : undefined
  return (
    after.text !== '' &&
    !sameWords(after.text, selected) &&
    !(after.near !== oldNear && sameWords(after.near, selected))
  )
}

/**
 * Tells the agent what the control shows after a choice, and says so when the
 * page seems to have ignored it or put the old one back. Many comboboxes keep
 * their input empty (or keep the search text) and show the choice beside it,
 * so an input alone never counts as proof that nothing was chosen.
 */
export function shownNote(
  selected: string,
  before: ShownChoice | undefined,
  after: ShownChoice | undefined,
  offered: readonly string[] = [],
): string | undefined {
  if (!after) return undefined
  if ('labels' in after) {
    const shows = after.labels.join(', ')
    return noteLine(selected, shows, after.labels.includes(selected))
  }
  const old = before && 'text' in before ? before : undefined
  if (after.text && sameWords(after.text, selected)) {
    return noteLine(selected, after.text, true)
  }
  if (after.near !== old?.near && sameWords(after.near, selected)) {
    return `Chose "${selected}"; beside its input the control now shows "${after.near}".`
  }
  if (!after.text) return undefined
  // Other text can be right too ("2 selected"), but not if nothing changed or
  // if it is another option.
  const shows = normalize(after.text)
  const isOther = offered.some((label) => normalize(label) === shows)
  return noteLine(selected, after.text, after.text !== old?.text && !isOther)
}

function noteLine(selected: string, shows: string, fits: boolean): string {
  const line = `Chose "${selected}"; the control now shows "${shows}".`
  return fits
    ? line
    : `${line} If that is not the choice, the page did not take it: look at the page before going on.`
}

/** Whether one text holds the other as whole words ("Male" is not in "Female"). */
function sameWords(a: string, b: string): boolean {
  return (
    hasWords(normalize(a), normalize(b)) || hasWords(normalize(b), normalize(a))
  )
}

/** Also keeps numbers whole: "5" is neither in "15" nor in "1.5". */
function hasWords(text: string, words: string): boolean {
  if (!words) return false
  const literal = words.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const edge = '[\\p{L}\\p{M}\\p{N}]'
  const before = /^\p{N}/u.test(words)
    ? `(?<!${edge}|\\p{N}[.,])`
    : `(?<!${edge})`
  const after = /\p{N}$/u.test(words) ? `(?!${edge}|[.,]\\p{N})` : `(?!${edge})`
  return new RegExp(`${before}${literal}${after}`, 'u').test(text)
}

function shownOptions(options: readonly SelectChoice[]): SelectChoice[] {
  return options.filter((option) => !option.hidden)
}

function listLabels(options: readonly SelectChoice[]): string[] {
  return shownOptions(options)
    .slice(0, MAX_LISTED_OPTIONS)
    .map((option) => option.label)
}

/** The option asked for is chosen already, so the page was left as it was. */
export function alreadyChosen(label: string): SelectOutcome {
  return {
    ok: true,
    selected: label,
    via: 'widget',
    note: `"${label}" was already chosen, so nothing was changed.`,
  }
}

export function refusal(
  code: SelectRefusalCode,
  message: string,
  extra: {
    options?: string[]
    optionsTotal?: number
    matches?: string[]
  } = {},
): SelectOutcome {
  return { ok: false, code, message, ...extra }
}

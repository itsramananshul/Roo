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
  | { ok: true; selected: string; via: 'native' | 'widget' }
  | {
      ok: false
      code: SelectRefusalCode
      message: string
      options?: string[]
      matches?: string[]
    }

export interface SelectChoice {
  label: string
  value?: string
  disabled?: boolean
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
 * case/whitespace-insensitive label, then a unique label containing it. Two
 * or more equally good matches are ambiguous rather than "the first one".
 */
export function matchOption(
  options: readonly SelectChoice[],
  value: string,
):
  | { kind: 'match'; index: number }
  | { kind: 'none' }
  | { kind: 'ambiguous'; indexes: number[] } {
  const tiers: Array<(option: SelectChoice) => boolean> = [
    (option) => option.value === value || option.label === value,
    (option) => normalize(option.label) === normalize(value),
    (option) => normalize(option.label).includes(normalize(value)),
  ]
  for (const tier of tiers) {
    const indexes = options
      .map((option, index) => (tier(option) ? index : -1))
      .filter((index) => index >= 0)
    if (indexes.length === 1) return { kind: 'match', index: indexes[0] ?? 0 }
    if (indexes.length > 1) {
      // Identical labels (a list that repeats an entry) are still one choice.
      const labels = new Set(indexes.map((i) => options[i]?.label))
      if (labels.size === 1) return { kind: 'match', index: indexes[0] ?? 0 }
      return { kind: 'ambiguous', indexes }
    }
  }
  return { kind: 'none' }
}

/** Turns a match result into an outcome or the typed refusal for it. */
export function resolveChoice(
  options: readonly SelectChoice[],
  value: string,
): { index: number } | SelectOutcome {
  const match = matchOption(options, value)
  if (match.kind === 'none') {
    return refusal(
      'option_not_found',
      `act select: no option matches "${value}".`,
      { options: listLabels(options) },
    )
  }
  if (match.kind === 'ambiguous') {
    return refusal(
      'ambiguous',
      `act select: "${value}" matches ${match.indexes.length} options; pass the exact label.`,
      {
        matches: match.indexes.map((i) => options[i]?.label ?? ''),
        options: listLabels(options),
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

function listLabels(options: readonly SelectChoice[]): string[] {
  return options.slice(0, MAX_LISTED_OPTIONS).map((option) => option.label)
}

export function refusal(
  code: SelectRefusalCode,
  message: string,
  extra: { options?: string[]; matches?: string[] } = {},
): SelectOutcome {
  return { ok: false, code, message, ...extra }
}

/**
 * How `code_check` decides whether an answer matches: pure functions, kept
 * apart from process handling so they can be unit-tested.
 */

export type CompareMode = 'exact' | 'lines' | 'tokens' | 'float'

/** Line endings normalised, trailing spaces and trailing blank lines dropped. */
export function normalizeLines(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map((line) => line.replace(/[ \t]+$/, ''))
    .join('\n')
    .replace(/\n+$/, '')
}

const NUMBER_RE = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/

/** |a - b| within tol, absolutely or relative to the larger magnitude. */
export function closeEnough(a: number, b: number, tolerance: number): boolean {
  if (Number.isNaN(a) || Number.isNaN(b))
    return Number.isNaN(a) && Number.isNaN(b)
  if (a === b) return true
  const diff = Math.abs(a - b)
  return (
    diff <= tolerance || diff <= tolerance * Math.max(Math.abs(a), Math.abs(b))
  )
}

export function outputsMatch(
  expected: string,
  actual: string,
  mode: CompareMode,
  tolerance: number,
): boolean {
  if (mode === 'exact') return expected === actual
  if (mode === 'lines')
    return normalizeLines(expected) === normalizeLines(actual)
  const want = expected.trim().split(/\s+/).filter(Boolean)
  const got = actual.trim().split(/\s+/).filter(Boolean)
  if (want.length !== got.length) return false
  return want.every((token, index) => {
    const other = got[index]
    if (token === other) return true
    if (mode === 'float' && NUMBER_RE.test(token) && NUMBER_RE.test(other)) {
      return closeEnough(Number(token), Number(other), tolerance)
    }
    return false
  })
}

function sortKey(value: unknown): string {
  return JSON.stringify(value) ?? 'undefined'
}

const SET_MARKER = '__roo_set__'

/** Items of a set marked by the function-test harness, if this is one. */
function setItems(value: unknown): unknown[] | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return undefined
  const keys = Object.keys(value)
  if (keys.length !== 1 || keys[0] !== SET_MARKER) return undefined
  const items = (value as Record<string, unknown>)[SET_MARKER]
  return Array.isArray(items) ? items : undefined
}

function matchSets(
  expected: unknown,
  actual: unknown,
  tolerance: number,
): boolean | undefined {
  const expectedSet = setItems(expected)
  const actualSet = setItems(actual)
  if (!expectedSet && !actualSet) return undefined
  const left = expectedSet ?? (Array.isArray(expected) ? expected : undefined)
  const right = actualSet ?? (Array.isArray(actual) ? actual : undefined)
  if (!left || !right || left.length !== right.length) return false
  const byKey = (items: unknown[]) =>
    [...items].sort((x, y) => sortKey(x).localeCompare(sortKey(y)))
  return (
    valuesMatch(byKey(left), byKey(right), tolerance) ||
    unorderedGreedy(left, right, tolerance)
  )
}

/**
 * Deep equality for function return values (as JSON). Numbers compare with
 * the tolerance when either is fractional; `unordered` ignores the order of
 * the top-level list ("return the pairs in any order").
 */
export function valuesMatch(
  expected: unknown,
  actual: unknown,
  tolerance: number,
  unordered = false,
): boolean {
  const sets = matchSets(expected, actual, tolerance)
  if (sets !== undefined) return sets
  if (unordered && Array.isArray(expected) && Array.isArray(actual)) {
    if (expected.length !== actual.length) return false
    const a = [...expected].sort((x, y) => sortKey(x).localeCompare(sortKey(y)))
    const b = [...actual].sort((x, y) => sortKey(x).localeCompare(sortKey(y)))
    return (
      valuesMatch(a, b, tolerance) ||
      unorderedGreedy(expected, actual, tolerance)
    )
  }
  if (typeof expected === 'number' && typeof actual === 'number') {
    return Number.isInteger(expected) && Number.isInteger(actual)
      ? expected === actual
      : closeEnough(expected, actual, tolerance)
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return false
    if (expected.length !== actual.length) return false
    return expected.every((item, index) =>
      valuesMatch(item, actual[index], tolerance),
    )
  }
  if (
    expected &&
    actual &&
    typeof expected === 'object' &&
    typeof actual === 'object'
  ) {
    const ek = Object.keys(expected as object).sort()
    const ak = Object.keys(actual as object).sort()
    if (ek.length !== ak.length || ek.some((key, index) => key !== ak[index]))
      return false
    return ek.every((key) =>
      valuesMatch(
        (expected as Record<string, unknown>)[key],
        (actual as Record<string, unknown>)[key],
        tolerance,
      ),
    )
  }
  return expected === actual
}

/**
 * Whether a JSON value holds a whole number too large for JavaScript to keep
 * exactly. Its last digits were already rounded off when the call was parsed,
 * so a function test with one cannot tell nearby answers apart.
 */
export function hasRoundedInteger(value: unknown): boolean {
  if (typeof value === 'number') {
    return Number.isInteger(value) && !Number.isSafeInteger(value)
  }
  return (
    !!value &&
    typeof value === 'object' &&
    Object.values(value).some(hasRoundedInteger)
  )
}

/** Fallback for unordered lists whose items only match within tolerance. */
function unorderedGreedy(
  expected: unknown[],
  actual: unknown[],
  tolerance: number,
): boolean {
  const left = [...actual]
  for (const item of expected) {
    const index = left.findIndex((candidate) =>
      valuesMatch(item, candidate, tolerance),
    )
    if (index < 0) return false
    left.splice(index, 1)
  }
  return true
}

/** Short, whitespace-visible rendering for a report line. */
export function preview(value: string, max = 400): string {
  const shown = value.length > max ? `${value.slice(0, max)}…` : value
  return (
    JSON.stringify(shown) +
    (value.length > max ? ` (${value.length} chars)` : '')
  )
}

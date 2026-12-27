/**
 * Significant-figure arithmetic for the `math` tool (action "sigfig").
 *
 * Values are kept exact (Rational) and only the final answer is rounded, the
 * way chemistry and physics courses teach it. Each intermediate result carries
 * its precision:
 *   - multiply, divide, whole-number powers: as many significant figures as
 *     the least precise operand;
 *   - add, subtract: rounded at the leftmost "last significant place" of the
 *     operands (e.g. 12.3 + 1.234 is good to the tenths).
 * Counting rules for written numbers: leading zeros never count; trailing
 * zeros count after a decimal point ("2.50" has 3) but not in a whole number
 * without one ("1200" has 2, "1200." has 4). Numbers listed as exact (counts,
 * defined conversions) and powers of ten written as 10^n never limit the
 * result. Rounding is half away from zero.
 */

import { formatScaled, Rational } from './rational'

interface Measured {
  value: Rational
  /** True when the last operation was an addition or subtraction. */
  bySum?: boolean
  /** Significant figures; Infinity for exact numbers. */
  sig: number
  /** Power of ten of the last significant digit; -Infinity for exact. */
  place: number
}

export interface SigFigStep {
  expression: string
  sig: number
  place: number
}

export interface SigFigResult {
  /** The rounded answer, e.g. "1.20e3" or "0.0450". */
  text: string
  latex: string
  sig: number
  /** Unrounded value, for reference. */
  exact: string
  steps: SigFigStep[]
}

/** How many significant figures a written number has, and its last significant place. */
export function countSigFigs(literal: string): { sig: number; place: number } {
  const match = /^[+-]?(\d*)(?:(\.)(\d*))?(?:[eE]([+-]?\d+))?$/.exec(
    literal.trim(),
  )
  if (!match) throw new Error(`Not a number: ${literal}`)
  const [, whole, dot, fraction = '', exp = '0'] = match
  const exponent = Number.parseInt(exp, 10)
  const digits = `${whole}${fraction}`
  const firstNonZero = digits.search(/[1-9]/)
  if (firstNonZero < 0) {
    // A written zero: its precision is set by its decimals ("0.00" → hundredths).
    const place = dot ? -fraction.length + exponent : exponent
    return { sig: 1, place }
  }
  let significant = digits.slice(firstNonZero)
  if (!dot) significant = significant.replace(/0+$/, '') || significant
  const sig = significant.length
  // Place of the last significant digit: the last written digit's place, moved
  // left past the trailing zeros that do not count.
  const lastDigitPlace = -fraction.length + exponent
  const droppedZeros = dot ? 0 : whole.length - whole.replace(/0+$/, '').length
  return { sig, place: lastDigitPlace + droppedZeros }
}

type Token =
  | { kind: 'num'; text: string }
  | { kind: 'op'; text: '+' | '-' | '*' | '/' | '^' }
  | { kind: 'paren'; text: '(' | ')' }

function tokenize(input: string): Token[] {
  const tokens: Token[] = []
  const text = input
    .replace(/[×·]/g, '*')
    .replace(/÷/g, '/')
    .replace(/[−–]/g, '-')
    .replace(/\*\*/g, '^')
    .replace(/(\d)\s*[x]\s*10\s*\^\s*/gi, '$1e') // "6.02 x 10^23" → 6.02e23
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    if (/\s/.test(ch)) {
      i++
      continue
    }
    const number = /^(\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(text.slice(i))
    if (number) {
      tokens.push({ kind: 'num', text: number[0] })
      i += number[0].length
      continue
    }
    if ('+-*/^'.includes(ch)) {
      tokens.push({ kind: 'op', text: ch as '+' })
      i++
      continue
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ kind: 'paren', text: ch })
      i++
      continue
    }
    throw new Error(
      `Unexpected "${ch}" in the sig-fig expression; use numbers, + - * / ^ and parentheses.`,
    )
  }
  return tokens
}

function magnitudeOrZero(value: Rational): number | undefined {
  return value.isZero() ? undefined : value.magnitude()
}

function fromProduct(value: Rational, sig: number): Measured {
  if (!Number.isFinite(sig)) return { value, sig, place: -Infinity }
  const mag = magnitudeOrZero(value)
  return { value, sig, place: mag === undefined ? -sig : mag - sig + 1 }
}

function fromSum(value: Rational, place: number): Measured {
  if (!Number.isFinite(place)) return { value, sig: Infinity, place }
  // Count the rounded value: 9.96 to the tenths is 10.0, which has three.
  const units = value.roundToPlace(place)
  const sig = units === 0n ? 1 : (units < 0n ? -units : units).toString().length
  return { value, sig, place, bySum: true }
}

class Parser {
  private pos = 0
  readonly steps: SigFigStep[] = []

  constructor(
    private readonly tokens: Token[],
    private readonly exact: Set<string>,
  ) {}

  parse(): Measured {
    const value = this.sum()
    if (this.pos < this.tokens.length) {
      throw new Error('Unexpected input after the end of the expression.')
    }
    return value
  }

  private peek(): Token | undefined {
    return this.tokens[this.pos]
  }

  private record(left: string, op: string, right: string, m: Measured) {
    this.steps.push({
      expression: `${left} ${op} ${right}`,
      sig: m.sig,
      place: m.place,
    })
  }

  private sum(): Measured {
    let left = this.product()
    for (;;) {
      const token = this.peek()
      if (token?.kind !== 'op' || (token.text !== '+' && token.text !== '-')) {
        return left
      }
      this.pos++
      const right = this.product()
      const value =
        token.text === '+'
          ? left.value.add(right.value)
          : left.value.sub(right.value)
      const next = fromSum(value, Math.max(left.place, right.place))
      this.record(
        plainNumber(left.value).text,
        token.text,
        plainNumber(right.value).text,
        next,
      )
      left = next
    }
  }

  private product(): Measured {
    let left = this.unary()
    for (;;) {
      const token = this.peek()
      if (token?.kind !== 'op' || (token.text !== '*' && token.text !== '/')) {
        return left
      }
      this.pos++
      const right = this.unary()
      const value =
        token.text === '*'
          ? left.value.mul(right.value)
          : left.value.div(right.value)
      const next = fromProduct(value, Math.min(left.sig, right.sig))
      this.record(
        plainNumber(left.value).text,
        token.text,
        plainNumber(right.value).text,
        next,
      )
      left = next
    }
  }

  private power(): Measured {
    const first = this.peek()
    const base = this.atom()
    const token = this.peek()
    if (token?.kind !== 'op' || token.text !== '^') return base
    this.pos++
    // The 10 of "6.02 × 10^23" is a scale, not a measurement: it never limits
    // the figures of the number it multiplies.
    if (first?.kind === 'num' && first.text === '10') {
      base.sig = Infinity
      base.place = -Infinity
    }
    const exponentToken = this.peek()
    let sign = 1
    if (exponentToken?.kind === 'op' && exponentToken.text === '-') {
      sign = -1
      this.pos++
    }
    const literal = this.peek()
    if (literal?.kind !== 'num' || !/^\d+$/.test(literal.text)) {
      throw new Error(
        'Exponents must be whole numbers (they are treated as exact).',
      )
    }
    this.pos++
    const exponent = sign * Number.parseInt(literal.text, 10)
    const next = fromProduct(base.value.pow(exponent), base.sig)
    this.record(plainNumber(base.value).text, '^', String(exponent), next)
    return next
  }

  private unary(): Measured {
    const token = this.peek()
    if (token?.kind === 'op' && (token.text === '-' || token.text === '+')) {
      this.pos++
      const inner = this.unary()
      return token.text === '-' ? { ...inner, value: inner.value.neg() } : inner
    }
    // A power binds tighter than a sign in front of it: -3.0^2 is -9.0.
    return this.power()
  }

  private atom(): Measured {
    const token = this.peek()
    if (!token) throw new Error('The expression ended early.')
    if (token.kind === 'paren' && token.text === '(') {
      this.pos++
      const inner = this.sum()
      const close = this.peek()
      if (close?.kind !== 'paren' || close.text !== ')') {
        throw new Error('Missing ")".')
      }
      this.pos++
      return inner
    }
    if (token.kind === 'num') {
      this.pos++
      const value = Rational.parse(token.text)
      if (this.exact.has(token.text)) {
        return { value, sig: Infinity, place: -Infinity }
      }
      return { value, ...countSigFigs(token.text) }
    }
    throw new Error(`Unexpected "${token.text}".`)
  }
}

/**
 * Formats an exact value rounded to `sig` figures at `place`. A product-type
 * result keeps its figure count when rounding carries into a new digit
 * (9.996 to 3 figures is 10.0); a sum-type result (`fixedPlace`) keeps its
 * decimal place instead (9.96 good to the tenths is 10.0, three figures).
 */
export function formatSigFigs(
  value: Rational,
  sig: number,
  place: number,
  fixedPlace = false,
): { text: string; latex: string } {
  let at = place
  let units = value.roundToPlace(at)
  if (!fixedPlace && units !== 0n) {
    const length = (units < 0n ? -units : units).toString().length
    if (length > sig) {
      at += length - sig
      units = value.roundToPlace(at)
    }
  }
  if (units === 0n) {
    const zero = formatScaled(0n, Math.min(at, 0))
    return { text: zero, latex: zero }
  }
  const digits = (units < 0n ? -units : units).toString()
  const magnitude = digits.length - 1 + at
  // Scientific notation when trailing zeros of a whole number would be
  // ambiguous, or the number is very large or very small.
  if (at <= 0 && magnitude < 6 && magnitude > -5) {
    const plain = formatScaled(units, at)
    return { text: plain, latex: plain }
  }
  const mantissa =
    (units < 0n ? '-' : '') +
    (digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits)
  return {
    text: `${mantissa}e${magnitude}`,
    latex: `${mantissa} \\times 10^{${magnitude}}`,
  }
}

/**
 * An unrounded value as text: plain decimals, or 1e-14 and 1e30 where plain
 * decimals would cut a small number down to 0 or be a long row of zeros.
 */
function plainNumber(
  value: Rational,
  maxDecimals = 12,
): { text: string; latex: string } {
  const plain = value.toDecimal(maxDecimals)
  if (value.isZero()) return { text: plain, latex: plain }
  const magnitude = value.magnitude()
  if (magnitude >= -6 && magnitude < 15) return { text: plain, latex: plain }
  const { text, latex } = formatSigFigs(value, 13, magnitude - 12)
  const short = text.replace(/\.?0+e/, 'e')
  // A large whole number keeps all its digits when rounding would lose some.
  if (magnitude > 0 && Rational.parse(short).compare(value) !== 0) {
    return { text: plain, latex: plain }
  }
  return { text: short, latex: latex.replace(/\.?0+ \\times/, ' \\times') }
}

export function evaluateSigFigs(
  expression: string,
  exact: string[] = [],
): SigFigResult {
  const tokens = tokenize(expression)
  if (tokens.length === 0) throw new Error('Empty expression.')
  const parser = new Parser(tokens, new Set(exact.map((value) => value.trim())))
  const result = parser.parse()
  if (!Number.isFinite(result.sig)) {
    const plain = plainNumber(result.value)
    return {
      ...plain,
      sig: Infinity,
      exact: plain.text,
      steps: parser.steps,
    }
  }
  const formatted = formatSigFigs(
    result.value,
    result.sig,
    result.place,
    result.bySum,
  )
  return {
    ...formatted,
    sig: result.sig,
    exact: plainNumber(result.value, 15).text,
    steps: parser.steps,
  }
}

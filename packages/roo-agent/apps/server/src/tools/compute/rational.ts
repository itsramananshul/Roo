/**
 * Exact rational numbers over BigInt, for the arithmetic the compute tools do
 * without Python: significant-figure arithmetic (sigfig.ts), where decimal
 * inputs must not pick up binary floating-point error, and balancing chemical
 * equations (chemistry.ts), which needs exact Gaussian elimination.
 */

function gcd(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y !== 0n) {
    const t = x % y
    x = y
    y = t
  }
  return x
}

export function pow10(exponent: number): bigint {
  return 10n ** BigInt(exponent)
}

export class Rational {
  readonly num: bigint
  readonly den: bigint

  constructor(num: bigint, den: bigint = 1n) {
    if (den === 0n) throw new Error('Division by zero.')
    const sign = den < 0n ? -1n : 1n
    const divisor = gcd(num, den) || 1n
    this.num = (sign * num) / divisor
    this.den = (sign * den) / divisor
  }

  static readonly ZERO = new Rational(0n)
  static readonly ONE = new Rational(1n)

  static of(value: number | bigint): Rational {
    if (typeof value === 'bigint') return new Rational(value)
    if (!Number.isInteger(value)) return Rational.parse(String(value))
    return new Rational(BigInt(value))
  }

  /** Parses a decimal literal such as "-12.50", "6.022e23" or ".5" exactly. */
  static parse(text: string): Rational {
    const match = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(
      text.trim(),
    )
    if (!match || (match[2] === '' && (match[3] ?? '') === '')) {
      throw new Error(`Not a decimal number: ${text}`)
    }
    const [, sign, whole, fraction = '', exp = '0'] = match
    const digits = BigInt(`${whole}${fraction}` || '0')
    const scale = Number.parseInt(exp, 10) - fraction.length
    const value =
      scale >= 0
        ? new Rational(digits * pow10(scale))
        : new Rational(digits, pow10(-scale))
    return sign === '-' ? value.neg() : value
  }

  neg(): Rational {
    return new Rational(-this.num, this.den)
  }

  abs(): Rational {
    return this.num < 0n ? this.neg() : this
  }

  add(other: Rational): Rational {
    return new Rational(
      this.num * other.den + other.num * this.den,
      this.den * other.den,
    )
  }

  sub(other: Rational): Rational {
    return this.add(other.neg())
  }

  mul(other: Rational): Rational {
    return new Rational(this.num * other.num, this.den * other.den)
  }

  div(other: Rational): Rational {
    if (other.num === 0n) throw new Error('Division by zero.')
    return new Rational(this.num * other.den, this.den * other.num)
  }

  /** Integer powers only; a negative exponent inverts. */
  pow(exponent: number): Rational {
    if (!Number.isInteger(exponent)) {
      throw new Error('Only whole-number exponents are exact.')
    }
    const e = BigInt(Math.abs(exponent))
    const raised = new Rational(this.num ** e, this.den ** e)
    return exponent < 0 ? Rational.ONE.div(raised) : raised
  }

  isZero(): boolean {
    return this.num === 0n
  }

  isInteger(): boolean {
    return this.den === 1n
  }

  compare(other: Rational): number {
    const diff = this.num * other.den - other.num * this.den
    return diff === 0n ? 0 : diff < 0n ? -1 : 1
  }

  /** floor(log10(|x|)) for x ≠ 0, computed exactly. */
  magnitude(): number {
    if (this.isZero()) throw new Error('Zero has no magnitude.')
    const abs = this.abs()
    let e = abs.num.toString().length - abs.den.toString().length
    // The digit-count estimate is off by at most one either way.
    while (abs.compare(Rational.power10(e)) < 0) e--
    while (abs.compare(Rational.power10(e + 1)) >= 0) e++
    return e
  }

  static power10(exponent: number): Rational {
    return exponent >= 0
      ? new Rational(pow10(exponent))
      : new Rational(1n, pow10(-exponent))
  }

  /** Rounds to a multiple of 10^place, halves away from zero. Returns the multiple's integer. */
  roundToPlace(place: number): bigint {
    const scaled = this.div(Rational.power10(place))
    const negative = scaled.num < 0n
    const n = negative ? -scaled.num : scaled.num
    const q = n / scaled.den
    const r = n % scaled.den
    const rounded = r * 2n >= scaled.den ? q + 1n : q
    return negative ? -rounded : rounded
  }

  toNumber(): number {
    return Number(this.num) / Number(this.den)
  }

  /** Plain decimal text with up to `maxDecimals` places (rounded). */
  toDecimal(maxDecimals = 12): string {
    const units = this.roundToPlace(-maxDecimals)
    return formatScaled(units, -maxDecimals, true)
  }

  toString(): string {
    return this.den === 1n ? this.num.toString() : `${this.num}/${this.den}`
  }
}

/**
 * Formats `units × 10^place` as plain decimal text. With `trim`, trailing
 * fractional zeros are dropped; without it they are kept (they are
 * significant in a sig-fig result).
 */
export function formatScaled(
  units: bigint,
  place: number,
  trim = false,
): string {
  const negative = units < 0n
  const digits = (negative ? -units : units).toString()
  let text: string
  if (place >= 0) {
    text = units === 0n ? '0' : digits + '0'.repeat(place)
  } else {
    const decimals = -place
    const padded = digits.padStart(decimals + 1, '0')
    const whole = padded.slice(0, padded.length - decimals)
    let fraction = padded.slice(padded.length - decimals)
    if (trim) fraction = fraction.replace(/0+$/, '')
    text = fraction ? `${whole}.${fraction}` : whole
  }
  return negative && /[1-9]/.test(text) ? `-${text}` : text
}

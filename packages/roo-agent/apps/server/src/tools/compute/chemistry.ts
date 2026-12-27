/**
 * Local chemistry for the `math` tool: formula parsing, molar mass, equation
 * balancing and stoichiometry. Pure TypeScript, so it works before (or
 * without) the Python runtime and needs no network.
 *
 * Atomic weights are IUPAC/CIAAW standard atomic weights, abridged to five
 * significant figures, using the conventional single value for elements
 * whose standard weight is an interval (H 1.008, C 12.011, ...). Elements
 * with no stable isotope use the mass number of their longest-lived isotope
 * (marked `radioactive`), as periodic tables print it in brackets.
 */

import { Rational } from './rational'

const WEIGHTS: Record<string, number> = {
  H: 1.008,
  He: 4.0026,
  Li: 6.94,
  Be: 9.0122,
  B: 10.81,
  C: 12.011,
  N: 14.007,
  O: 15.999,
  F: 18.998,
  Ne: 20.18,
  Na: 22.99,
  Mg: 24.305,
  Al: 26.982,
  Si: 28.085,
  P: 30.974,
  S: 32.06,
  Cl: 35.45,
  Ar: 39.95,
  K: 39.098,
  Ca: 40.078,
  Sc: 44.956,
  Ti: 47.867,
  V: 50.942,
  Cr: 51.996,
  Mn: 54.938,
  Fe: 55.845,
  Co: 58.933,
  Ni: 58.693,
  Cu: 63.546,
  Zn: 65.38,
  Ga: 69.723,
  Ge: 72.63,
  As: 74.922,
  Se: 78.971,
  Br: 79.904,
  Kr: 83.798,
  Rb: 85.468,
  Sr: 87.62,
  Y: 88.906,
  Zr: 91.224,
  Nb: 92.906,
  Mo: 95.95,
  Tc: 97,
  Ru: 101.07,
  Rh: 102.91,
  Pd: 106.42,
  Ag: 107.87,
  Cd: 112.41,
  In: 114.82,
  Sn: 118.71,
  Sb: 121.76,
  Te: 127.6,
  I: 126.9,
  Xe: 131.29,
  Cs: 132.91,
  Ba: 137.33,
  La: 138.91,
  Ce: 140.12,
  Pr: 140.91,
  Nd: 144.24,
  Pm: 145,
  Sm: 150.36,
  Eu: 151.96,
  Gd: 157.25,
  Tb: 158.93,
  Dy: 162.5,
  Ho: 164.93,
  Er: 167.26,
  Tm: 168.93,
  Yb: 173.05,
  Lu: 174.97,
  Hf: 178.49,
  Ta: 180.95,
  W: 183.84,
  Re: 186.21,
  Os: 190.23,
  Ir: 192.22,
  Pt: 195.08,
  Au: 196.97,
  Hg: 200.59,
  Tl: 204.38,
  Pb: 207.2,
  Bi: 208.98,
  Po: 209,
  At: 210,
  Rn: 222,
  Fr: 223,
  Ra: 226,
  Ac: 227,
  Th: 232.04,
  Pa: 231.04,
  U: 238.03,
  Np: 237,
  Pu: 244,
  Am: 243,
  Cm: 247,
  Bk: 247,
  Cf: 251,
  Es: 252,
  Fm: 257,
  Md: 258,
  No: 259,
  Lr: 262,
  Rf: 267,
  Db: 268,
  Sg: 269,
  Bh: 270,
  Hs: 269,
  Mt: 278,
  Ds: 281,
  Rg: 282,
  Cn: 285,
  Nh: 286,
  Fl: 289,
  Mc: 290,
  Lv: 293,
  Ts: 294,
  Og: 294,
  // Hydrogen isotopes as commonly written in formulas.
  D: 2.0141,
  T: 3.016,
}

/** Elements without a standard atomic weight (bracketed mass numbers). */
const RADIOACTIVE = new Set([
  'Tc',
  'Pm',
  'Po',
  'At',
  'Rn',
  'Fr',
  'Ra',
  'Ac',
  'Np',
  'Pu',
  'Am',
  'Cm',
  'Bk',
  'Cf',
  'Es',
  'Fm',
  'Md',
  'No',
  'Lr',
  'Rf',
  'Db',
  'Sg',
  'Bh',
  'Hs',
  'Mt',
  'Ds',
  'Rg',
  'Cn',
  'Nh',
  'Fl',
  'Mc',
  'Lv',
  'Ts',
  'Og',
])

export function atomicWeight(symbol: string): number | undefined {
  return WEIGHTS[symbol]
}

export interface ParsedFormula {
  /** Element symbol → atom count, in order of first appearance. */
  counts: Map<string, number>
  /** Net charge written in the formula (e.g. "SO4^2-" → -2). */
  charge: number
}

/**
 * Splits a trailing charge off a species: "SO4^2-", "SO4^{2-}", "SO4{2-}",
 * "Fe^3+", or bare signs "Na+", "Cl-", "Fe+++". A single element followed by
 * one digit and a bare sign ("Cu2+", "O2-") is read as that charge; other
 * digits directly before a bare sign ("NH4+") are atom counts, so their
 * multi-charge ions need the caret. "e-" (or "e^-") is an electron.
 */
function splitCharge(text: string): { body: string; charge: number } {
  if (/^e(?:\^?-|\^\{-\})$/.test(text)) return { body: '', charge: -1 }
  const marked = /(?:\^\{?|\{)(\d*)([+-])\}?$/.exec(text)
  if (marked) {
    const size = marked[1] ? Number.parseInt(marked[1], 10) : 1
    return {
      body: text.slice(0, marked.index),
      charge: marked[2] === '-' ? -size : size,
    }
  }
  const ion = /^([A-Z][a-z]?)(\d)([+-])$/.exec(text)
  if (ion && WEIGHTS[ion[1]] !== undefined) {
    const size = Number.parseInt(ion[2], 10)
    return { body: ion[1], charge: ion[3] === '-' ? -size : size }
  }
  const bare = /(\++|-+)$/.exec(text)
  if (bare && bare.index > 0) {
    const size = bare[1].length
    return {
      body: text.slice(0, bare.index),
      charge: bare[1][0] === '-' ? -size : size,
    }
  }
  return { body: text, charge: 0 }
}

/** LaTeX for a formula: "SO4^2-" → \mathrm{SO_{4}^{2-}}, "CuSO4·5H2O" keeps the 5 inline. */
export function formulaLatex(formula: string): string {
  const { body, charge } = splitCharge(formula.trim().replace(/\s+/g, ''))
  if (!body && charge === -1) return '\\mathrm{e^{-}}'
  const subscripted = splitHydrateParts(body)
    .map((part) => part.replace(/([A-Za-z)\]}])(\d+(?:\.\d+)?)/g, '$1_{$2}'))
    .join('\\cdot ')
  const size = Math.abs(charge)
  const sup =
    charge === 0 ? '' : `^{${size > 1 ? size : ''}${charge > 0 ? '+' : '-'}}`
  return `\\mathrm{${subscripted}${sup}}`
}

function positiveFormula(text: string): Map<string, number> | undefined {
  if (!text) return undefined
  try {
    const counts = parseGroup(text, text)
    return counts.size > 0 && [...counts.values()].every((count) => count > 0)
      ? counts
      : undefined
  } catch {
    return undefined
  }
}

/**
 * Splits a formula into hydrate parts. A dot is a decimal point next to a
 * decimal number (Fe0.95O, O6.5, 0.5H2O), but stays a hydrate dot before a
 * whole multiplier and another formula (CuSO4.5H2O, CuSO4·5H2O).
 */
function splitHydrateParts(body: string): string[] {
  const parts: string[] = []
  for (const chunk of body.split(/[·•*]/)) {
    if (!chunk) {
      parts.push('')
      continue
    }
    let start = 0
    for (let i = 0; i < chunk.length; i++) {
      if (chunk[i] !== '.') continue
      const before = chunk[i - 1] ?? ''
      const after = chunk[i + 1] ?? ''
      if (!/\d/.test(before) || !/\d/.test(after)) {
        parts.push(chunk.slice(start, i))
        start = i + 1
        continue
      }
      const window = chunk.slice(start)
      const left = window.slice(0, i - start)
      const right = window.slice(i - start + 1)
      const hydrate = /^([1-9]\d*)((?:[A-Z]|\(|\[).*)$/.exec(right)
      const leftCounts = positiveFormula(left)
      if (
        hydrate &&
        leftCounts &&
        leftCounts.size > 1 &&
        positiveFormula(hydrate[2])
      ) {
        parts.push(left)
        start = i + 1
      }
    }
    parts.push(chunk.slice(start))
  }
  return parts
}

/**
 * Parses a formula such as "Ca(OH)2", "K4[Fe(CN)6]", "CuSO4·5H2O",
 * "CuSO4*5H2O", "Fe0.95O" or "SO4^2-". Hydrate parts may carry a leading
 * multiplier, including decimals such as "CaSO4·0.5H2O".
 */
export function parseFormula(input: string): ParsedFormula {
  const trimmed = input.trim().replace(/\s+/g, '')
  if (!trimmed) throw new Error('Empty formula.')
  const { body, charge } = splitCharge(trimmed)
  const counts = new Map<string, number>()
  const parts = body ? splitHydrateParts(body) : []
  for (const part of parts) {
    if (!part) throw new Error(`Malformed formula: ${input}`)
    const lead = /^(\d+(?:\.\d+)?)(.*)$/.exec(part)
    const multiplier = lead ? Number.parseFloat(lead[1]) : 1
    const group = parseGroup(lead ? lead[2] : part, input)
    for (const [element, count] of group) {
      counts.set(element, (counts.get(element) ?? 0) + count * multiplier)
    }
  }
  return { counts, charge }
}

function parseGroup(text: string, original: string): Map<string, number> {
  const stack: Map<string, number>[] = [new Map()]
  const closers: Record<string, string> = { '(': ')', '[': ']', '{': '}' }
  const opened: string[] = []
  let i = 0
  const readCount = (): number => {
    const match = /^\d+(?:\.\d+)?/.exec(text.slice(i))
    if (!match) return 1
    i += match[0].length
    return Number.parseFloat(match[0])
  }
  while (i < text.length) {
    const ch = text[i]
    if (ch in closers) {
      opened.push(closers[ch])
      stack.push(new Map())
      i++
      continue
    }
    if (ch === ')' || ch === ']' || ch === '}') {
      if (opened.pop() !== ch) {
        throw new Error(`Unbalanced brackets in ${original}`)
      }
      i++
      const count = readCount()
      const inner = stack.pop() as Map<string, number>
      const outer = stack[stack.length - 1]
      for (const [element, n] of inner) {
        outer.set(element, (outer.get(element) ?? 0) + n * count)
      }
      continue
    }
    const element = /^[A-Z][a-z]?/.exec(text.slice(i))
    if (!element) {
      throw new Error(
        `Cannot read "${text.slice(i)}" in ${original}: element symbols start with a capital letter (e.g. Co, not CO for cobalt).`,
      )
    }
    let symbol = element[0]
    // "Co" vs "C" + "o": prefer the two-letter symbol only if it exists.
    if (symbol.length === 2 && WEIGHTS[symbol] === undefined) {
      symbol = symbol[0]
    }
    if (WEIGHTS[symbol] === undefined) {
      throw new Error(`Unknown element "${symbol}" in ${original}.`)
    }
    i += symbol.length
    const count = readCount()
    const top = stack[stack.length - 1]
    top.set(symbol, (top.get(symbol) ?? 0) + count)
  }
  if (opened.length > 0) throw new Error(`Unbalanced brackets in ${original}`)
  return stack[0]
}

export interface MolarMassResult {
  formula: string
  molarMass: number
  charge: number
  breakdown: Array<{
    element: string
    count: number
    atomicWeight: number
    mass: number
    percent: number
  }>
  radioactive: string[]
}

export function molarMass(formula: string): MolarMassResult {
  const parsed = parseFormula(formula)
  if (parsed.counts.size === 0) throw new Error(`No elements in ${formula}.`)
  let total = 0
  const rows = [...parsed.counts].map(([element, count]) => {
    const weight = WEIGHTS[element]
    const mass = weight * count
    total += mass
    return { element, count, atomicWeight: weight, mass, percent: 0 }
  })
  for (const row of rows) row.percent = (row.mass / total) * 100
  return {
    formula,
    molarMass: total,
    charge: parsed.charge,
    breakdown: rows,
    radioactive: rows
      .map((row) => row.element)
      .filter((element) => RADIOACTIVE.has(element)),
  }
}

/** Rounds for display without float noise (0.1 + 0.2 → 0.3). */
export function roundTo(value: number, decimals: number): string {
  return Number(value.toFixed(decimals)).toString()
}

export function formatMolarMass(result: MolarMassResult): {
  text: string
  latex: string
} {
  const mass = roundTo(result.molarMass, 3)
  const lines = [
    `M(${result.formula}) = ${mass} g/mol`,
    ...result.breakdown.map(
      (row) =>
        `  ${row.element}: ${row.count} × ${row.atomicWeight} = ${roundTo(row.mass, 3)} g/mol (${roundTo(row.percent, 2)}% by mass)`,
    ),
  ]
  if (result.charge !== 0) {
    lines.push(
      `Charge ${result.charge > 0 ? '+' : ''}${result.charge}: electron mass is ignored (under 0.001 g/mol per charge).`,
    )
  }
  if (result.radioactive.length > 0) {
    lines.push(
      `${result.radioactive.join(', ')} ha${result.radioactive.length > 1 ? 've' : 's'} no standard atomic weight; the mass number of the longest-lived isotope was used.`,
    )
  }
  lines.push(
    'Atomic weights: IUPAC standard atomic weights, abridged (conventional values).',
  )
  return {
    text: lines.join('\n'),
    latex: `M(${formulaLatex(result.formula)}) = ${mass}\\ \\mathrm{g\\,mol^{-1}}`,
  }
}

// ------------------------------------------------------------ equations ----

export interface Species {
  formula: string
  parsed: ParsedFormula
  side: 'reactant' | 'product'
}

const ARROW_RE = /\s*(?:<=>|<->|⇌|⟶|→|--+>|==+>|->|=>|=)\s*/

/** Splits "2 H2 + O2 -> 2 H2O" into species, dropping any written coefficients. */
export function parseEquation(equation: string): Species[] {
  const sides = equation.split(ARROW_RE)
  if (sides.length !== 2) {
    throw new Error(
      'Write the equation as "reactants -> products", e.g. "H2 + O2 -> H2O".',
    )
  }
  const species: Species[] = []
  sides.forEach((side, index) => {
    // " + " (with spaces) separates species, so "Na+ + Cl-" keeps its
    // charges; without spaces a "+" followed by a formula separates.
    const terms = /\s\+\s/.test(side)
      ? side.split(/\s+\+\s+/)
      : side.split(/\+(?=\s*[A-Z0-9([])/)
    for (const raw of terms) {
      const term = raw.trim()
      if (!term) continue
      // Formulas never start with a digit, so leading digits are a coefficient.
      const formula = term.replace(/^\d+\s*/, '')
      species.push({
        formula,
        parsed: parseFormula(formula),
        side: index === 0 ? 'reactant' : 'product',
      })
    }
  })
  if (
    !species.some((s) => s.side === 'reactant') ||
    !species.some((s) => s.side === 'product')
  ) {
    throw new Error('The equation needs at least one reactant and one product.')
  }
  return species
}

/** Basis of the nullspace of a rational matrix (rows × cols), by exact elimination. */
export function nullspace(matrix: Rational[][], cols: number): Rational[][] {
  const rows = matrix.map((row) => [...row])
  const pivots: number[] = []
  let r = 0
  for (let c = 0; c < cols && r < rows.length; c++) {
    const pivot = rows.findIndex((row, index) => index >= r && !row[c].isZero())
    if (pivot < 0) continue
    ;[rows[r], rows[pivot]] = [rows[pivot], rows[r]]
    const lead = rows[r][c]
    rows[r] = rows[r].map((value) => value.div(lead))
    for (let other = 0; other < rows.length; other++) {
      if (other === r || rows[other][c].isZero()) continue
      const factor = rows[other][c]
      rows[other] = rows[other].map((value, k) =>
        value.sub(factor.mul(rows[r][k])),
      )
    }
    pivots.push(c)
    r++
  }
  const free = [...Array(cols).keys()].filter((c) => !pivots.includes(c))
  return free.map((f) => {
    const vector = Array.from({ length: cols }, () => Rational.ZERO)
    vector[f] = Rational.ONE
    pivots.forEach((c, rowIndex) => {
      vector[c] = rows[rowIndex][f].neg()
    })
    return vector
  })
}

function gcdBig(a: bigint, b: bigint): bigint {
  let x = a < 0n ? -a : a
  let y = b < 0n ? -b : b
  while (y) [x, y] = [y, x % y]
  return x
}

export interface BalancedEquation {
  species: Species[]
  coefficients: number[]
  text: string
  latex: string
}

/**
 * Balances an equation by conservation of each element (and of charge, for
 * ionic equations): the coefficients are the smallest positive integer vector
 * in the nullspace of the composition matrix.
 */
export function balanceEquation(equation: string): BalancedEquation {
  const species = parseEquation(equation)
  const elements = [
    ...new Set(species.flatMap((s) => [...s.parsed.counts.keys()])),
  ]
  const charged = species.some((s) => s.parsed.charge !== 0)
  const sign = (s: Species) => (s.side === 'reactant' ? 1 : -1)
  const matrix = elements.map((element) =>
    species.map((s) =>
      Rational.of(sign(s) * (s.parsed.counts.get(element) ?? 0)),
    ),
  )
  if (charged) {
    matrix.push(species.map((s) => Rational.of(sign(s) * s.parsed.charge)))
  }
  const basis = nullspace(matrix, species.length)
  if (basis.length === 0) {
    throw new Error(
      'This equation cannot be balanced: check the formulas (an element appears on only one side?).',
    )
  }
  if (basis.length > 1) {
    throw new Error(
      'This equation has no unique balance: it combines independent reactions. Balance each reaction separately or add the missing species.',
    )
  }
  const vector = basis[0]
  const lcm = vector.reduce((acc, v) => (acc * v.den) / gcdBig(acc, v.den), 1n)
  let ints = vector.map((v) => (v.num * lcm) / v.den)
  if (ints.every((n) => n <= 0n)) ints = ints.map((n) => -n)
  if (ints.some((n) => n <= 0n)) {
    throw new Error(
      'No balance with every species taking part: check which side each species is on.',
    )
  }
  const divisor = ints.reduce((acc, n) => gcdBig(acc, n), 0n)
  const coefficients = ints.map((n) => Number(n / divisor))
  const side = (which: Species['side'], latex: boolean) =>
    species
      .map((s, i) => ({ s, c: coefficients[i] }))
      .filter(({ s }) => s.side === which)
      .map(({ s, c }) => {
        const formula = latex ? formulaLatex(s.formula) : s.formula
        return c === 1 ? formula : `${c} ${formula}`
      })
      .join(' + ')
  return {
    species,
    coefficients,
    text: `${side('reactant', false)} -> ${side('product', false)}`,
    latex: `${side('reactant', true)} \\rightarrow ${side('product', true)}`,
  }
}

export interface StoichAmount {
  species: string
  value: number
  unit: 'g' | 'mol'
}

function sigDigits(value: number): string {
  return Number(value.toPrecision(6)).toString()
}

/**
 * Amounts for a balanced equation from one or more known amounts: with
 * several reactants given it finds the limiting reagent and the excess left;
 * with a product given it works backwards to the reactants needed.
 */
export function stoichiometry(
  equation: string,
  amounts: StoichAmount[],
): { text: string; latex: string } {
  const balanced = balanceEquation(equation)
  const { species, coefficients } = balanced
  const masses = species.map((s) =>
    s.parsed.counts.size > 0 ? molarMass(s.formula).molarMass : 0,
  )
  const indexOf = (name: string) => {
    const wanted = name.trim().replace(/\s+/g, '')
    const index = species.findIndex(
      (s) => s.formula.replace(/\s+/g, '') === wanted,
    )
    if (index < 0) {
      throw new Error(`${name} is not in the equation (${balanced.text}).`)
    }
    return index
  }
  const lines = [`Balanced: ${balanced.text}`]
  if (amounts.length === 0) {
    lines.push(
      ...species.map((s, i) =>
        masses[i]
          ? `M(${s.formula}) = ${roundTo(masses[i], 3)} g/mol`
          : `${s.formula}: no mass`,
      ),
    )
    return { text: lines.join('\n'), latex: balanced.latex }
  }
  const given = amounts.map((amount) => {
    const index = indexOf(amount.species)
    if (!(amount.value >= 0)) throw new Error('Amounts must be non-negative.')
    const moles =
      amount.unit === 'mol'
        ? amount.value
        : amount.value / (masses[index] || Number.NaN)
    if (!Number.isFinite(moles))
      throw new Error(`${amount.species} has no molar mass to convert grams.`)
    return { ...amount, index, moles, extent: moles / coefficients[index] }
  })
  const reactantsGiven = given.filter(
    (g) => species[g.index].side === 'reactant',
  )
  const limiting =
    reactantsGiven.length > 0
      ? reactantsGiven.reduce((min, g) => (g.extent < min.extent ? g : min))
      : given[0]
  const extent = limiting.extent
  for (const g of given) {
    lines.push(
      `Given ${g.value} ${g.unit} ${species[g.index].formula} = ${sigDigits(g.moles)} mol`,
    )
  }
  if (reactantsGiven.length > 1) {
    lines.push(
      `Limiting reagent: ${species[limiting.index].formula} (reaction extent ${sigDigits(extent)} mol)`,
    )
  }
  lines.push(
    'Amounts for that extent (consumed for reactants, formed for products):',
  )
  species.forEach((s, i) => {
    const moles = extent * coefficients[i]
    const grams = masses[i] ? `, ${sigDigits(moles * masses[i])} g` : ''
    lines.push(`  ${s.formula} (${s.side}): ${sigDigits(moles)} mol${grams}`)
  })
  for (const g of reactantsGiven) {
    if (g === limiting) continue
    const left = g.moles - extent * coefficients[g.index]
    lines.push(
      `Excess ${species[g.index].formula} left: ${sigDigits(left)} mol${masses[g.index] ? `, ${sigDigits(left * masses[g.index])} g` : ''}`,
    )
  }
  lines.push(
    'Full-precision values; round the final answer to the significant figures of the given amounts.',
  )
  return { text: lines.join('\n'), latex: balanced.latex }
}

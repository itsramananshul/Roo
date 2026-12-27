import { describe, expect, it } from 'bun:test'
import {
  balanceEquation,
  formulaLatex,
  molarMass,
  parseFormula,
  stoichiometry,
} from '../../../src/tools/compute/chemistry'
import { Rational } from '../../../src/tools/compute/rational'
import {
  countSigFigs,
  evaluateSigFigs,
} from '../../../src/tools/compute/sigfig'

describe('Rational', () => {
  it('parses decimal literals exactly', () => {
    expect(Rational.parse('0.1').add(Rational.parse('0.2')).toString()).toBe(
      '3/10',
    )
    expect(Rational.parse('6.022e23').toString()).toBe(
      '602200000000000000000000',
    )
    expect(Rational.parse('-.5').toString()).toBe('-1/2')
  })

  it('finds the exact decimal magnitude', () => {
    expect(Rational.parse('999.999').magnitude()).toBe(2)
    expect(Rational.parse('1000').magnitude()).toBe(3)
    expect(Rational.parse('0.00450').magnitude()).toBe(-3)
  })

  it('rounds halves away from zero', () => {
    expect(Rational.parse('2.5').roundToPlace(0)).toBe(3n)
    expect(Rational.parse('-2.5').roundToPlace(0)).toBe(-3n)
    expect(Rational.parse('2.449').roundToPlace(-1)).toBe(24n)
  })
})

describe('significant figures', () => {
  it('counts written significant figures', () => {
    expect(countSigFigs('1200')).toEqual({ sig: 2, place: 2 })
    expect(countSigFigs('1200.')).toEqual({ sig: 4, place: 0 })
    expect(countSigFigs('0.00450')).toEqual({ sig: 3, place: -5 })
    expect(countSigFigs('1.20e3')).toEqual({ sig: 3, place: 1 })
    expect(countSigFigs('0.0')).toEqual({ sig: 1, place: -1 })
  })

  it('applies the multiplication and addition rules', () => {
    expect(evaluateSigFigs('2.50 * 3.1').text).toBe('7.8')
    expect(evaluateSigFigs('12.3 + 1.234').text).toBe('13.5')
    expect(evaluateSigFigs('12.31 * 4.5 / 2.0').text).toBe('28')
    expect(evaluateSigFigs('1200 * 2.0').text).toBe('2.4e3')
    expect(evaluateSigFigs('3.0^2').text).toBe('9.0')
  })

  it('counts the figures of a sum that rounds up a digit', () => {
    const result = evaluateSigFigs('5.16 + 4.8')
    expect(result.text).toBe('10.0')
    expect(result.sig).toBe(3)
  })

  it('rounds only at the end and handles carries', () => {
    expect(evaluateSigFigs('9.996 * 1.00').text).toBe('10.0')
    expect(evaluateSigFigs('9.96 + 0.04').text).toBe('10.00')
    expect(evaluateSigFigs('(12.31 - 12.30) * 4.567').text).toBe('0.05')
    expect(evaluateSigFigs('1.0 - 1.0').text).toBe('0.0')
  })

  it('keeps exact numbers from limiting precision', () => {
    expect(evaluateSigFigs('2 * 3.14159', ['2']).text).toBe('6.28318')
    expect(evaluateSigFigs('2 * 3.14159').text).toBe('6')
  })

  it('reads scientific notation written with x 10^', () => {
    const result = evaluateSigFigs('6.02 x 10^23 * 2.000')
    expect(result.text).toBe('1.20e24')
    expect(result.latex).toBe('1.20 \\times 10^{24}')
  })

  it('squares before it applies a minus sign', () => {
    expect(evaluateSigFigs('-3.0^2').text).toBe('-9.0')
    expect(evaluateSigFigs('(-3.0)^2').text).toBe('9.0')
    expect(evaluateSigFigs('2.0 * -3.0').text).toBe('-6.0')
  })

  it('does not let the 10 of a power of ten limit the figures', () => {
    expect(evaluateSigFigs('6.02 × 10^23').text).toBe('6.02e23')
    expect(evaluateSigFigs('6.02*10^23 * 2.00').text).toBe('1.20e24')
    expect(evaluateSigFigs('5.0*10^-3').text).toBe('0.0050')
    expect(evaluateSigFigs('6.02 x 10^ 23').text).toBe('6.02e23')
  })

  it('shows very small and very large exact values', () => {
    const small = evaluateSigFigs('10^-14')
    expect(small.text).toBe('1e-14')
    expect(small.latex).toBe('1 \\times 10^{-14}')
    expect(evaluateSigFigs('10^-3 * 10^-12').text).toBe('1e-15')
    expect(evaluateSigFigs('10^14 / 10^29').text).toBe('1e-15')
    expect(evaluateSigFigs('-1.25*10^-14', ['1.25']).text).toBe('-1.25e-14')
    expect(evaluateSigFigs('10^3 + 10^-2').text).toBe('1000.01')
    expect(evaluateSigFigs('10^30').text).toBe('1e30')
    expect(evaluateSigFigs('10^30 + 1', ['1']).text).toBe(
      '1000000000000000000000000000001',
    )
  })

  it('does not show a tiny unrounded value or step as 0', () => {
    const result = evaluateSigFigs('2.0*10^-20 * 3.0')
    expect(result.exact).toBe('6e-20')
    expect(result.steps.at(-1)?.expression).toBe('2e-20 * 3')
  })

  it('rejects input it cannot read', () => {
    expect(() => evaluateSigFigs('sqrt(2)')).toThrow()
    expect(() => evaluateSigFigs('2^0.5')).toThrow(/whole numbers/)
  })
})

describe('chemistry', () => {
  it('parses nested groups, hydrates and charges', () => {
    expect(Object.fromEntries(parseFormula('K4[Fe(CN)6]').counts)).toEqual({
      K: 4,
      Fe: 1,
      C: 6,
      N: 6,
    })
    expect(Object.fromEntries(parseFormula('CuSO4·5H2O').counts)).toEqual({
      Cu: 1,
      S: 1,
      O: 9,
      H: 10,
    })
    expect(parseFormula('SO4^2-').charge).toBe(-2)
    expect(parseFormula('Na+').charge).toBe(1)
    expect(parseFormula('e-').charge).toBe(-1)
  })

  it('reads decimal subscripts and hydrate multipliers', () => {
    expect(Object.fromEntries(parseFormula('CaSO4·0.5H2O').counts)).toEqual({
      Ca: 1,
      S: 1,
      O: 4.5,
      H: 1,
    })
    expect(molarMass('CaSO4·0.5H2O').molarMass).toBeCloseTo(145.14, 2)
    expect(Object.fromEntries(parseFormula('Fe0.95O').counts)).toEqual({
      Fe: 0.95,
      O: 1,
    })
    expect(molarMass('Fe0.95O').molarMass).toBeCloseTo(69.05, 2)
    expect(Object.fromEntries(parseFormula('YBa2Cu3O6.5').counts)).toEqual({
      Y: 1,
      Ba: 2,
      Cu: 3,
      O: 6.5,
    })
    // A plain dot before a whole multiplier is still the old hydrate form.
    expect(Object.fromEntries(parseFormula('CuSO4.5H2O').counts)).toEqual({
      Cu: 1,
      S: 1,
      O: 9,
      H: 10,
    })
    expect(Object.fromEntries(parseFormula('Fe1.5O').counts)).toEqual({
      Fe: 1.5,
      O: 1,
    })
    expect(Object.fromEntries(parseFormula('La1.5Sr0.5CuO4').counts)).toEqual({
      La: 1.5,
      Sr: 0.5,
      Cu: 1,
      O: 4,
    })
  })

  it('computes molar masses from IUPAC abridged weights', () => {
    expect(molarMass('H2O').molarMass).toBeCloseTo(18.015, 3)
    expect(molarMass('C6H12O6').molarMass).toBeCloseTo(180.156, 3)
    expect(molarMass('CuSO4*5H2O').molarMass).toBeCloseTo(249.677, 3)
    expect(molarMass('NaCl').molarMass).toBeCloseTo(58.44, 2)
    expect(molarMass('Tc').radioactive).toEqual(['Tc'])
  })

  it('reads a bare digit before a charge as the charge of one ion', () => {
    const calcium = parseFormula('Ca2+')
    expect(Object.fromEntries(calcium.counts)).toEqual({ Ca: 1 })
    expect(calcium.charge).toBe(2)
    expect(molarMass('Ca2+').molarMass).toBeCloseTo(40.078, 3)
    const ammonium = parseFormula('NH4+')
    expect(Object.fromEntries(ammonium.counts)).toEqual({ N: 1, H: 4 })
    expect(ammonium.charge).toBe(1)
    const permanganate = parseFormula('MnO4-')
    expect(Object.fromEntries(permanganate.counts)).toEqual({ Mn: 1, O: 4 })
    expect(permanganate.charge).toBe(-1)
    expect(balanceEquation('Ag+ + Cu -> Ag + Cu2+').text).toBe(
      '2 Ag+ + Cu -> 2 Ag + Cu2+',
    )
  })

  it('explains unreadable formulas', () => {
    expect(() => parseFormula('Xx2')).toThrow(/Unknown element/)
    expect(() => parseFormula('Ca(OH2')).toThrow(/Unbalanced/)
    expect(() => parseFormula('co2')).toThrow(/capital letter/)
  })

  it('balances molecular and ionic equations', () => {
    expect(balanceEquation('H2 + O2 -> H2O').text).toBe('2 H2 + O2 -> 2 H2O')
    expect(balanceEquation('C3H8 + O2 -> CO2 + H2O').coefficients).toEqual([
      1, 5, 3, 4,
    ])
    expect(
      balanceEquation('KMnO4 + HCl -> KCl + MnCl2 + H2O + Cl2').coefficients,
    ).toEqual([2, 16, 2, 2, 8, 5])
    expect(
      balanceEquation('MnO4^- + Fe^2+ + H^+ -> Mn^2+ + Fe^3+ + H2O')
        .coefficients,
    ).toEqual([1, 5, 8, 1, 5, 4])
    expect(balanceEquation('Cu + Ag+ -> Cu^2+ + Ag').coefficients).toEqual([
      1, 2, 1, 2,
    ])
    expect(balanceEquation('2H2+O2=2H2O').text).toBe('2 H2 + O2 -> 2 H2O')
  })

  it('accepts longer reaction arrows', () => {
    for (const arrow of ['-->', '==>', '⟶', '→']) {
      expect(balanceEquation(`H2 + O2 ${arrow} H2O`).text).toBe(
        '2 H2 + O2 -> 2 H2O',
      )
    }
    expect(balanceEquation('CaCO3 --> CaO + CO2').coefficients).toEqual([
      1, 1, 1,
    ])
  })

  it('refuses equations without a unique balance', () => {
    expect(() => balanceEquation('H2 -> O2')).toThrow(/cannot be balanced/)
    expect(() => balanceEquation('C + O2 -> CO + CO2')).toThrow(
      /no unique balance/,
    )
  })

  it('writes formula LaTeX with subscripts and charges', () => {
    expect(formulaLatex('SO4^2-')).toBe('\\mathrm{SO_{4}^{2-}}')
    expect(formulaLatex('CuSO4·5H2O')).toBe('\\mathrm{CuSO_{4}\\cdot 5H_{2}O}')
    expect(formulaLatex('Fe0.95O')).toBe('\\mathrm{Fe_{0.95}O}')
    expect(formulaLatex('CaSO4·0.5H2O')).toBe(
      '\\mathrm{CaSO_{4}\\cdot 0.5H_{2}O}',
    )
  })

  it('finds the limiting reagent and the excess', () => {
    const { text } = stoichiometry('H2 + O2 -> H2O', [
      { species: 'H2', value: 4, unit: 'g' },
      { species: 'O2', value: 16, unit: 'g' },
    ])
    expect(text).toContain('Limiting reagent: O2')
    expect(text).toMatch(/H2O \(product\): 1\.0000\d* mol, 18\.01\d* g/)
    expect(text).toContain('Excess H2 left')
  })

  it('works backwards from a product', () => {
    const { text } = stoichiometry('C3H8 + O2 -> CO2 + H2O', [
      { species: 'CO2', value: 3, unit: 'mol' },
    ])
    expect(text).toMatch(/O2 \(reactant\): 5 mol/)
  })
})

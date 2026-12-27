/**
 * Expressions given to `math` and `plot` must never run as Python: `math` asks
 * nobody first, and only macOS confines it.
 *
 * These start the helper directly, with a Python that has sympy: set
 * ROO_SYMPY_PYTHON to its path, or ROO_PYTHON_DIR to a managed runtime.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { computeEnv, runLimited } from '../../../src/tools/compute/confine'
import type { HelperReply } from '../../../src/tools/compute/helper'
import {
  helperArgv,
  parseHelperOutput,
} from '../../../src/tools/compute/helper'
import { COMPUTE_HELPER } from '../../../src/tools/compute/helper-source'
import {
  ensurePythonRuntime,
  PYTHON_DIR_ENV,
} from '../../../src/tools/compute/python-runtime'

const available =
  !!process.env.ROO_SYMPY_PYTHON || !!process.env[PYTHON_DIR_ENV]
const TIMEOUT_MS = 60_000

let python: string
let dir: string

async function compute(request: Record<string, unknown>): Promise<HelperReply> {
  const result = await runLimited({
    argv: helperArgv(python),
    cwd: dir,
    env: computeEnv({ workspace: dir }),
    stdin: `${JSON.stringify(COMPUTE_HELPER)}\n${JSON.stringify(request)}`,
  })
  const reply = parseHelperOutput(result.stdout)
  if (!reply) throw new Error(result.stderr)
  return reply
}

function simplify(expr: string): Promise<HelperReply> {
  return compute({ op: 'sympy', action: 'simplify', expr })
}

it('the helper hands no text to Python to run', () => {
  expect(COMPUTE_HELPER).not.toMatch(/\bparse_expr\b|\beval\(|\bexec\(/)
})

it('solves in numbers only after unknown functions were refused', () => {
  // sympy's nsolve writes the equations as Python; _nsolve checks them first.
  expect(COMPUTE_HELPER.match(/\w*(?:\(\))?\.nsolve\(/g)).toEqual([
    '_sympy().nsolve(',
  ])
})

describe.skipIf(!available)('expressions', () => {
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-expression-'))
    python =
      process.env.ROO_SYMPY_PYTHON ?? (await ensurePythonRuntime()).python
  }, TIMEOUT_MS)
  beforeEach(() => rmSync(join(dir, 'ran'), { force: true }))
  afterAll(() => rmSync(dir, { recursive: true, force: true }))

  // Each of these wrote the file "ran" when sympy evaluated the text.
  const WRITES: [string, string][] = [
    ['a builtin', "open('ran', 'w')"],
    ['an import', "__import__('pathlib').Path('ran').touch()"],
    ['text that sympy reads', `sin("open('ran', 'w')")`],
    ['text handed to S', `S("open('ran', 'w')")`],
    ['text in an option', `Poly(x, x, domain="open('ran', 'w')")`],
    [
      'a hidden attribute',
      "(1).__class__.__base__.__subclasses__() + [open('ran', 'w')]",
    ],
    ['a list', "[open('ran', 'w'), 1]"],
  ]
  for (const [how, expr] of WRITES) {
    it(
      `never run as code through ${how}`,
      async () => {
        const reply = await simplify(expr)
        expect(existsSync(join(dir, 'ran'))).toBe(false)
        expect(reply.error).toContain('could not parse')
      },
      TIMEOUT_MS,
    )
  }

  it(
    'never run as code through the other inputs',
    async () => {
      const code = "open('ran', 'w')"
      const x = { op: 'sympy', expr: 'x', var: 'x' }
      for (const request of [
        { ...x, action: 'evaluate', subs: { x: code } },
        { ...x, action: 'integrate', lower: code, upper: '1' },
        { ...x, action: 'limit', to: code },
        { ...x, action: 'series', at: code },
        { ...x, action: 'matrix', expr: `[[${code}]]` },
        { ...x, action: 'solve', expr: `x = ${code}` },
      ]) {
        expect((await compute(request)).error).toContain('could not parse')
      }
      const variable = await compute({ ...x, action: 'diff', var: code })
      expect(variable.error).toContain('var must be variable names')
      expect(existsSync(join(dir, 'ran'))).toBe(false)
    },
    TIMEOUT_MS,
  )

  it(
    'reach no function by name that is not maths',
    async () => {
      for (const name of ['exec', 'preview', 'lambdify', 'print_latex']) {
        const reply = await simplify(`${name}(x)`)
        expect(reply.error).toContain(`${name}() is not available here`)
      }
      const method = await simplify('(x + 1).__reduce__()')
      expect(method.error).toContain('is not available here')
    },
    TIMEOUT_MS,
  )

  it(
    'ends a function without brackets at *, / or the next function',
    async () => {
      expect((await simplify('sin x cos x')).text).toBe('sin(2*x)/2')
      expect(
        (
          await compute({
            op: 'sympy',
            action: 'diff',
            expr: 'sin x * e^x',
          })
        ).text,
      ).toBe('sqrt(2)*exp(x)*sin(x + pi/4)')
      const integral = await compute({
        op: 'sympy',
        action: 'integrate',
        expr: 'cos x sin x',
        lower: 0,
        upper: 'pi/2',
      })
      expect(integral.text).toBe('1/2')
      expect(integral.numeric).toStartWith('0.5')
      expect(
        (await compute({ op: 'sympy', action: 'evaluate', expr: 'sqrt 2 * 3' }))
          .text,
      ).toContain('3*sqrt(2)')
      expect((await simplify('sin x ^ cos x')).text).toBe('sin(x**cos(x))')
    },
    TIMEOUT_MS,
  )

  it(
    'checks decimal matrices as exact fractions before giving an inverse',
    async () => {
      const singular = await compute({
        op: 'sympy',
        action: 'matrix',
        expr: '[[0.1,0.2,0.3],[0.4,0.5,0.6],[0.7,0.8,0.9]]',
      })
      expect(singular.text).toContain('rank: 2')
      expect(singular.text).toContain('determinant: 0')
      expect(singular.text).not.toContain('inverse:')
      const scaled = await compute({
        op: 'sympy',
        action: 'matrix',
        expr: '[[1.1,2.2,3.3],[4.4,5.5,6.6],[7.7,8.8,9.9]]',
      })
      expect(scaled.text).toContain('rank: 2')
      expect(scaled.text).toContain('determinant: 0')
      expect(scaled.text).not.toContain('inverse:')
      const det = await compute({
        op: 'sympy',
        action: 'matrix',
        matrixOp: 'det',
        expr: '[[0.1,0.2],[0.3,0.5]]',
      })
      expect(Number(det.text)).toBeCloseTo(-0.01, 6)
      const poly = await compute({
        op: 'sympy',
        action: 'matrix',
        matrixOp: 'charpoly',
        expr: '[[0.1,0.2],[0.3,0.5]]',
      })
      expect(poly.text).toBe('lambda**2 - 0.6*lambda - 0.01')
      const eigen = await compute({
        op: 'sympy',
        action: 'matrix',
        matrixOp: 'eigen',
        expr: '[[0.1,0.2],[0.3,0.5]]',
      })
      expect(eigen.text).toContain('eigenvalue -0.0162')
      expect(eigen.text).not.toContain('sqrt')
    },
    TIMEOUT_MS,
  )

  it(
    'reads mixed numbers as a whole number and a fraction',
    async () => {
      const length = await compute({
        op: 'units',
        expr: '3 1/2 inch',
        to: 'cm',
      })
      expect(length.text).toContain('8.89')
      const volume = await compute({
        op: 'units',
        expr: '2 1/2 cups',
        to: 'mL',
      })
      expect(Number(volume.value)).toBeCloseTo(591.47, 1)
      expect(
        (
          await compute({
            op: 'sympy',
            action: 'evaluate',
            expr: '2 1/2 + 1',
          })
        ).text,
      ).toStartWith('7/2 = 3.5')
      expect(
        (
          await compute({
            op: 'sympy',
            action: 'evaluate',
            expr: '1/2 3/4',
          })
        ).text,
      ).toStartWith('3/8')
    },
    TIMEOUT_MS,
  )

  it(
    'puts each bar series value above its own category',
    async () => {
      const reordered = await compute({
        op: 'plot_data',
        kind: 'bar',
        outdir: join(dir, 'bars-reordered'),
        series: [
          { x: ['Jan', 'Feb', 'Mar'], y: [1, 2, 3], label: 'A' },
          { x: ['Mar', 'Feb', 'Jan'], y: [30, 20, 10], label: 'B' },
        ],
      })
      const aligned = await compute({
        op: 'plot_data',
        kind: 'bar',
        outdir: join(dir, 'bars-aligned'),
        series: [
          { x: ['Jan', 'Feb', 'Mar'], y: [1, 2, 3], label: 'A' },
          { x: ['Jan', 'Feb', 'Mar'], y: [10, 20, 30], label: 'B' },
        ],
      })
      expect(reordered.error).toBeUndefined()
      expect(aligned.error).toBeUndefined()
      expect(
        readFileSync(reordered.files?.[0] ?? '').equals(
          readFileSync(aligned.files?.[0] ?? ''),
        ),
      ).toBe(true)
      const mismatch = await compute({
        op: 'plot_data',
        kind: 'bar',
        outdir: join(dir, 'bars-mismatch'),
        series: [
          { x: ['Jan', 'Feb'], y: [1, 2] },
          { x: ['Jan', 'Mar'], y: [1, 2] },
        ],
      })
      expect(mismatch.error).toContain('categories')
    },
    TIMEOUT_MS,
  )

  it(
    'fits constant data and sends no NaN in the reply',
    async () => {
      const fit = await compute({
        op: 'fit',
        x: [1, 2, 3, 4],
        y: [5, 5, 5, 5],
        plot: false,
      })
      expect(fit.error).toBeUndefined()
      expect(fit.r2).toBeNull()
      expect(fit.text).toContain('slope = 0 ± 0')
      expect(fit.text).toContain('intercept = 5 ± 0')
      expect(fit.text).toContain('R² = not defined')
      expect(fit.text).toContain('Pearson r = not defined')
      const withError = await compute({
        op: 'fit',
        x: [1, 2, 3, 4],
        y: [5, 5, 5, 5],
        yErr: [1, 1, 1, 1],
        plot: false,
      })
      expect(withError.error).toBeUndefined()
      const params = withError.params as { stderr: number }[]
      expect(params).toHaveLength(2)
      for (const param of params) expect(param.stderr).toBeGreaterThan(0)
    },
    TIMEOUT_MS,
  )

  it(
    'solves an equation with an absolute value',
    async () => {
      const reply = await compute({
        op: 'sympy',
        action: 'solve',
        expr: 'abs(x-2) = 3',
      })
      expect(reply.error).toBeUndefined()
      expect(reply.text).toContain('x = -1')
      expect(reply.text).toContain('x = 5')
    },
    TIMEOUT_MS,
  )

  it(
    'still read maths the way people write it',
    async () => {
      const results: [string, string][] = [
        ['2x + 3 x', '5*x'],
        ['sin(x)^2 + cos(x)^2', '1'],
        ['5! / 3!', '20'],
        ['(1 + 2i)(1 - 2i)', '5'],
        ['Matrix([[1, 2], [3, 4]]).det()', '-2'],
        ['open_1 + 1', 'open_1 + 1'],
        ['Matrix([[1, 2], [3, 4]])[0, 1] + max(1, 5)', '7'],
        ["limit(1/x, x, 0, '-')", '-oo'],
        ['(x^2).subs({x: 3})', '9'],
        ["Rational('1/2') + Symbol('y') - y + S.Half", '1'],
        ['factorint(12)[2]', '2'],
      ]
      for (const [expr, text] of results) {
        expect([expr, (await simplify(expr)).text]).toEqual([expr, text])
      }
      expect((await simplify('nsolve(cos(x) - x, x, 1)')).text).toContain(
        '0.739085',
      )
    },
    TIMEOUT_MS * 2,
  )
})

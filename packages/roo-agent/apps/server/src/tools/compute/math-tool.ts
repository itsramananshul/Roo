/**
 * The `math` tool: exact math and science.
 *
 *   symbolic (sympy, managed Python): simplify, expand, factor, solve, diff,
 *     integrate, limit, series, matrix, evaluate
 *   units (pint): conversion with dimension checking
 *   constant (scipy.constants, CODATA)
 *   sigfig, molar_mass, balance, stoichiometry: local TypeScript
 *     (sigfig.ts, chemistry.ts), no Python or network needed
 *   compound: PubChem PUG REST lookup
 *
 * Every result has plain text and LaTeX. Python-backed actions run the
 * confined one-shot helper (helper.ts), so the first use sets up Python.
 */

import { z } from 'zod/v4'
import {
  balanceEquation,
  formatMolarMass,
  molarMass,
  stoichiometry,
} from './chemistry'
import { runComputeHelper } from './helper'
import { formatCompounds, guessNamespace, lookupCompound } from './pubchem'
import {
  type ComputeContext,
  type ComputeToolResult,
  errorText,
  fail,
} from './result'
import { evaluateSigFigs } from './sigfig'

const SYMBOLIC_ACTIONS = [
  'simplify',
  'expand',
  'factor',
  'solve',
  'diff',
  'integrate',
  'limit',
  'series',
  'matrix',
  'evaluate',
] as const

export const mathInput = z
  .object({
    action: z
      .enum([
        ...SYMBOLIC_ACTIONS,
        'units',
        'constant',
        'sigfig',
        'molar_mass',
        'balance',
        'stoichiometry',
        'compound',
      ])
      .describe('What to compute; see the tool description.'),
    expr: z
      .string()
      .max(20_000)
      .optional()
      .describe(
        'The input: an expression ("x^2 - 4", "sin(x)/x"); equations for solve separated by ";" ("x + y = 3; x - y = 1"); a matrix for matrix ("[[1, 2], [3, 4]]"); a quantity for units ("3.2 ft/s", "5 kg * 9.81 m/s^2"); a measured-number expression for sigfig ("12.31 * 4.5 / 2.0"); a formula for molar_mass ("CuSO4·5H2O"); a reaction for balance/stoichiometry ("C3H8 + O2 -> CO2 + H2O"); a name, CID, formula or SMILES for compound; a constant name for constant ("Avogadro", "h", "electron mass"). Use ^ or ** for powers.',
      ),
    var: z
      .string()
      .optional()
      .describe(
        'Variable(s), comma-separated: what to solve for, differentiate or integrate with respect to (default: the only free symbol).',
      ),
    order: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        'diff: derivative order (default 1). series: number of terms (default 6).',
      ),
    lower: z
      .union([z.string(), z.number()])
      .optional()
      .describe(
        'integrate: lower limit (with upper for a definite integral; "oo" is infinity).',
      ),
    upper: z
      .union([z.string(), z.number()])
      .optional()
      .describe('integrate: upper limit.'),
    to: z
      .union([z.string(), z.number()])
      .optional()
      .describe(
        'limit: the point ("0", "oo"). units: the target unit ("km/h", "degF", "J/(mol*K)").',
      ),
    direction: z
      .enum(['+', '-', '+-'])
      .optional()
      .describe('limit: one-sided "+" or "-" (default two-sided).'),
    at: z
      .union([z.string(), z.number()])
      .optional()
      .describe('series: expansion point (default 0).'),
    matrix_op: z
      .enum([
        'summary',
        'det',
        'inverse',
        'rref',
        'rank',
        'eigen',
        'nullspace',
        'transpose',
        'charpoly',
      ])
      .optional()
      .describe(
        'matrix: which result (default summary: size, rank, determinant, inverse).',
      ),
    digits: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe('Significant digits for numeric approximations (default 15).'),
    subs: z
      .record(z.string(), z.union([z.string(), z.number()]))
      .optional()
      .describe('evaluate: values to substitute, e.g. {"x": 2, "k": "1/3"}.'),
    exact: z
      .array(z.string())
      .optional()
      .describe(
        'sigfig: numbers in expr that are exact (counts, defined conversions) and never limit precision, e.g. ["2", "100"].',
      ),
    amounts: z
      .array(
        z.object({
          species: z.string().describe('Formula as written in the equation.'),
          value: z.number().nonnegative(),
          unit: z.enum(['g', 'mol']),
        }),
      )
      .max(10)
      .optional()
      .describe(
        'stoichiometry: known amounts; two or more reactants finds the limiting reagent.',
      ),
    namespace: z
      .enum(['name', 'cid', 'formula', 'smiles'])
      .optional()
      .describe('compound: how to read expr (default: guessed).'),
  })
  .strict()

export type MathInput = z.infer<typeof mathInput>

export const MATH_DESCRIPTION = `Exact math and science, with every answer in plain text and LaTeX. Use it to verify a numeric or symbolic answer before entering or submitting it, instead of doing algebra, calculus or unit conversions in your head. Actions: simplify, expand, factor, solve (equations, systems, inequalities), diff, integrate (indefinite or definite), limit, series, matrix (det, inverse, rref, rank, eigen, nullspace), evaluate (exact value and N-digit decimal, with subs) — all exact via sympy; units (convert quantities with dimension checking: "60 mph" to "m/s"); constant (CODATA physical constants with uncertainty); sigfig (arithmetic on measured numbers with significant-figure rules); molar_mass (from a formula, with mass percent); balance (chemical equations, including ionic ones written like "Fe^3+"); stoichiometry (grams/moles of every species, limiting reagent, excess); compound (PubChem lookup by name, CID, formula or SMILES: formula, molecular weight, SMILES, InChIKey, properties). Symbolic, units and constant actions run in Roo's managed Python (set up on first use); molar_mass, balance, stoichiometry and sigfig run locally; compound queries PubChem over the network.`

function formatHelper(
  reply: Record<string, unknown>,
  setupNote?: string,
): ComputeToolResult {
  if (typeof reply.error === 'string') {
    return fail([setupNote, reply.error].filter(Boolean).join('\n\n'))
  }
  const lines = [
    setupNote,
    reply.text as string,
    reply.numeric ? `≈ ${reply.numeric}` : '',
    reply.note ? `(${reply.note})` : '',
    reply.latex ? `LaTeX: ${reply.latex}` : '',
  ]
  return { text: lines.filter(Boolean).join('\n') }
}

function requireExpr(args: MathInput): string {
  const expr = args.expr?.trim()
  if (!expr) throw new Error(`${args.action} needs expr.`)
  return expr
}

export async function runMath(
  args: MathInput,
  ctx: ComputeContext,
): Promise<ComputeToolResult> {
  try {
    const expr = requireExpr(args)
    switch (args.action) {
      case 'sigfig': {
        const result = evaluateSigFigs(expr, args.exact)
        const sig = Number.isFinite(result.sig)
          ? `${result.sig} significant figure${result.sig === 1 ? '' : 's'}`
          : 'exact (no measured numbers)'
        const steps = result.steps.map(
          (step) =>
            `  ${step.expression} → ${Number.isFinite(step.sig) ? `${step.sig} s.f.` : 'exact'}`,
        )
        return {
          text: [
            `${expr} = ${result.text} (${sig})`,
            `Unrounded: ${result.exact}`,
            steps.length > 0
              ? `Steps (precision carried, rounded only at the end):\n${steps.join('\n')}`
              : '',
            'Rules: × ÷ and powers keep the fewest significant figures; + − keep the coarsest decimal place; rounding is half away from zero.',
            `LaTeX: ${result.latex}`,
          ]
            .filter(Boolean)
            .join('\n'),
        }
      }
      case 'molar_mass': {
        const formatted = formatMolarMass(molarMass(expr))
        return { text: `${formatted.text}\nLaTeX: ${formatted.latex}` }
      }
      case 'balance': {
        const balanced = balanceEquation(expr)
        return { text: `${balanced.text}\nLaTeX: ${balanced.latex}` }
      }
      case 'stoichiometry': {
        const result = stoichiometry(expr, args.amounts ?? [])
        return { text: `${result.text}\nLaTeX: ${result.latex}` }
      }
      case 'compound': {
        const namespace = args.namespace ?? guessNamespace(expr)
        const compounds = await lookupCompound(expr, namespace, ctx.signal)
        return { text: formatCompounds(expr, namespace, compounds) }
      }
      case 'units': {
        const { reply, setupNote } = await runComputeHelper(
          {
            op: 'units',
            expr,
            to: args.to === undefined ? undefined : String(args.to),
          },
          { fullAccess: ctx.fullAccess, signal: ctx.signal },
        )
        return formatHelper(reply, setupNote)
      }
      case 'constant': {
        const { reply, setupNote } = await runComputeHelper(
          { op: 'constant', name: expr },
          { fullAccess: ctx.fullAccess, signal: ctx.signal },
        )
        return formatHelper(reply, setupNote)
      }
      default: {
        const { reply, setupNote } = await runComputeHelper(
          {
            op: 'sympy',
            action: args.action,
            expr,
            var: args.var,
            order: args.order,
            lower: args.lower,
            upper: args.upper,
            to: args.to,
            direction: args.direction,
            at: args.at,
            matrixOp: args.matrix_op,
            digits: args.digits,
            subs: args.subs,
          },
          { fullAccess: ctx.fullAccess, signal: ctx.signal },
        )
        return formatHelper(reply, setupNote)
      }
    }
  } catch (error) {
    return fail(errorText(error))
  }
}

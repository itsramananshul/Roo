/**
 * The `plot` tool: graphs, regressions and equation images, drawn with
 * matplotlib in the managed Python (helper-source.ts) and saved into the
 * conversation's workspace under plots/. The PNG is also returned as an image
 * so the agent can look at what it made.
 */

import { join } from 'node:path'
import { z } from 'zod/v4'
import { ensureSandboxWorkspace } from '../sandbox/workspace'
import { runComputeHelper } from './helper'
import {
  attachPngs,
  type ComputeContext,
  type ComputeToolResult,
  errorText,
  fail,
  requireConversation,
  shownPath,
} from './result'

const numberList = z.array(z.number()).max(100_000)

export const plotInput = z
  .object({
    action: z
      .enum(['function', 'data', 'fit', 'equation'])
      .describe(
        'function: plot formulas of one variable. data: scatter/line/bar/histogram of numbers. fit: regression with parameters, uncertainties and R² (plotted unless plot=false). equation: render LaTeX math to an image.',
      ),
    functions: z
      .array(z.string().min(1))
      .max(8)
      .optional()
      .describe('function: expressions in var, e.g. ["sin(x)", "x^2/4"].'),
    var: z.string().optional().describe('function: the variable (default x).'),
    range: z
      .tuple([
        z.union([z.number(), z.string()]),
        z.union([z.number(), z.string()]),
      ])
      .optional()
      .describe(
        'function: [low, high] for var (default [-10, 10]; "2*pi" works).',
      ),
    ylim: z
      .tuple([z.number(), z.number()])
      .optional()
      .describe('Fixed y-axis range.'),
    kind: z
      .enum(['scatter', 'line', 'bar', 'histogram'])
      .optional()
      .describe('data: chart type (default line).'),
    x: numberList
      .optional()
      .describe('data/fit: x values (data: omit for 0, 1, 2, ...).'),
    y: numberList
      .optional()
      .describe('data/fit: y values (histogram: the samples).'),
    categories: z
      .array(z.string())
      .max(200)
      .optional()
      .describe('data (bar): category labels instead of x.'),
    series: z
      .array(
        z.object({
          x: z.array(z.union([z.number(), z.string()])).optional(),
          y: numberList,
          label: z.string().optional(),
        }),
      )
      .max(8)
      .optional()
      .describe('data: several series instead of x/y (a legend is drawn).'),
    bins: z
      .number()
      .int()
      .min(1)
      .max(500)
      .optional()
      .describe('histogram: number of bins (default automatic).'),
    model: z
      .enum(['linear', 'polynomial', 'exponential', 'power', 'logarithmic'])
      .optional()
      .describe(
        'fit: model (default linear). exponential y=a·e^(bx), power y=a·x^b, logarithmic y=a+b·ln x.',
      ),
    degree: z
      .number()
      .int()
      .min(2)
      .max(10)
      .optional()
      .describe('fit (polynomial): degree (default 2).'),
    through_origin: z
      .boolean()
      .optional()
      .describe(
        'fit (linear): force the intercept to 0, e.g. a Beer–Lambert calibration with a blank.',
      ),
    y_err: numberList
      .optional()
      .describe(
        'fit: per-point y uncertainties (weights the fit; drawn as error bars).',
      ),
    predict: z
      .array(z.number())
      .max(100)
      .optional()
      .describe('fit: x values to predict y for.'),
    inverse: z
      .array(z.number())
      .max(100)
      .optional()
      .describe(
        'fit: y readings to convert back to x, e.g. unknown absorbances to concentrations on a calibration curve.',
      ),
    plot: z
      .boolean()
      .optional()
      .describe('fit: draw the data and fit line (default true).'),
    latex: z
      .string()
      .max(2000)
      .optional()
      .describe(
        'equation: math in LaTeX (matplotlib mathtext subset), e.g. "\\int_0^1 x^2\\,dx = \\frac{1}{3}".',
      ),
    title: z.string().max(200).optional(),
    xlabel: z.string().max(200).optional(),
    ylabel: z.string().max(200).optional(),
    logx: z.boolean().optional(),
    logy: z.boolean().optional(),
    format: z
      .enum(['png', 'svg'])
      .optional()
      .describe(
        'Also save an SVG when "svg" (a PNG is always saved and shown).',
      ),
    name: z
      .string()
      .max(60)
      .optional()
      .describe('File name stem (default: the action).'),
  })
  .strict()

export type PlotInput = z.infer<typeof plotInput>

export const PLOT_DESCRIPTION = `Draw graphs and fit data, saved as PNG (and optionally SVG) in this conversation's workspace under plots/ and shown to you as an image. Actions: function (plot formulas like "sin(x)" or "x^3 - 2x" over a range), data (scatter, line, bar or histogram, several series with a legend), fit (linear, polynomial, exponential, power or logarithmic regression: parameters with standard errors and 95% intervals, R², predictions and inverse predictions, e.g. a Beer's-law calibration curve and unknown concentrations), equation (render LaTeX math to an image without a TeX install). Use it when a user needs a graph, a trend line or regression numbers, or an equation picture for a document or form. Runs in Roo's managed Python (set up on first use).`

function safeStem(name: string | undefined, fallback: string): string {
  const cleaned = (name ?? '')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return cleaned || fallback
}

export async function runPlot(
  args: PlotInput,
  ctx: ComputeContext,
): Promise<ComputeToolResult> {
  try {
    const conversationId = requireConversation(ctx)
    const workspace = await ensureSandboxWorkspace(conversationId)
    const common = {
      outdir: join(workspace, 'plots'),
      title: args.title,
      xlabel: args.xlabel,
      ylabel: args.ylabel,
      logx: args.logx,
      logy: args.logy,
      format: args.format,
      ylim: args.ylim,
    }
    let request: Record<string, unknown>
    switch (args.action) {
      case 'function':
        request = {
          ...common,
          op: 'plot_function',
          functions: args.functions,
          var: args.var,
          range: args.range,
          name: safeStem(args.name, 'function'),
        }
        break
      case 'data': {
        const series =
          args.series ??
          (args.y ? [{ x: args.categories ?? args.x, y: args.y }] : undefined)
        request = {
          ...common,
          op: 'plot_data',
          kind: args.kind ?? 'line',
          series,
          bins: args.bins,
          name: safeStem(args.name, args.kind ?? 'line'),
        }
        break
      }
      case 'fit':
        request = {
          ...common,
          op: 'fit',
          x: args.x,
          y: args.y,
          model: args.model ?? 'linear',
          degree: args.degree,
          throughOrigin: args.through_origin,
          yErr: args.y_err,
          predict: args.predict,
          inverse: args.inverse,
          plot: args.plot ?? true,
          name: safeStem(args.name, 'fit'),
        }
        break
      case 'equation':
        request = {
          op: 'equation',
          outdir: common.outdir,
          format: args.format,
          latex: args.latex,
          name: safeStem(args.name, 'equation'),
        }
        break
    }
    const { reply, setupNote } = await runComputeHelper(request, {
      workDir: workspace,
      fullAccess: ctx.fullAccess,
      signal: ctx.signal,
    })
    if (typeof reply.error === 'string') {
      return fail([setupNote, reply.error].filter(Boolean).join('\n\n'))
    }
    const files = (reply.files ?? []).filter((file) => typeof file === 'string')
    const lines = [
      setupNote,
      reply.text,
      reply.latex && args.action === 'fit' ? `LaTeX: ${reply.latex}` : '',
      files.length > 0
        ? `Saved in the workspace: ${files.map((file) => shownPath(workspace, file)).join(', ')}`
        : '',
    ]
    return {
      text: lines.filter(Boolean).join('\n'),
      images: await attachPngs(workspace, files, ctx.fullAccess),
    }
  } catch (error) {
    return fail(errorText(error))
  }
}

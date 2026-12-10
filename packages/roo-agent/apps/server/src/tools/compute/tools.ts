/**
 * The compute tools in one table, independent of how they are served.
 *
 * Two thin adapters expose them: ai-sdk-tools.ts for the native agent loop
 * and mcp-tools.ts for the shared /mcp catalogue that ACP CLI agents
 * (Claude Code, Codex, OpenCode) use. Both read names, schemas, descriptions
 * and runners from here, so the tools behave the same for every agent.
 */

import type { z } from 'zod/v4'
import { CODE_CHECK_DESCRIPTION, codeCheckInput, runCodeCheck } from './checker'
import { CITE_DESCRIPTION, citeInput, runCite } from './citations'
import { MATH_DESCRIPTION, mathInput, runMath } from './math-tool'
import { PLOT_DESCRIPTION, plotInput, runPlot } from './plot-tool'
import { PYTHON_DESCRIPTION, pythonInput, runPython } from './python-tool'
import type { ComputeContext, ComputeToolResult } from './result'

export interface ComputeToolSpec {
  name: string
  title: string
  description: string
  // biome-ignore lint/suspicious/noExplicitAny: each spec pairs its own schema with its runner.
  input: z.ZodObject<any>
  /** Changes nothing outside the workspace (kept for read-only catalogues when true). */
  readOnly: boolean
  /** Talks to outside services. */
  openWorld: boolean
  /** Needs a workspace: the conversation's, or for unleased MCP clients their own. */
  needsWorkspace: boolean
  // biome-ignore lint/suspicious/noExplicitAny: validated by `input` before the call.
  run: (args: any, ctx: ComputeContext) => Promise<ComputeToolResult>
}

export const COMPUTE_TOOLS: ComputeToolSpec[] = [
  {
    name: 'python',
    title: 'Run Python',
    description: PYTHON_DESCRIPTION,
    input: pythonInput,
    readOnly: false,
    openWorld: false,
    needsWorkspace: true,
    run: runPython,
  },
  {
    name: 'code_check',
    title: 'Check code against tests',
    description: CODE_CHECK_DESCRIPTION,
    input: codeCheckInput,
    readOnly: false,
    openWorld: false,
    needsWorkspace: true,
    run: runCodeCheck,
  },
  {
    name: 'math',
    title: 'Exact math and science',
    description: MATH_DESCRIPTION,
    input: mathInput,
    readOnly: true,
    openWorld: true,
    needsWorkspace: false,
    run: runMath,
  },
  {
    name: 'plot',
    title: 'Plot and fit data',
    description: PLOT_DESCRIPTION,
    input: plotInput,
    readOnly: false,
    openWorld: false,
    needsWorkspace: true,
    run: runPlot,
  },
  {
    name: 'cite',
    title: 'Format a citation',
    description: CITE_DESCRIPTION,
    input: citeInput,
    readOnly: true,
    openWorld: true,
    needsWorkspace: false,
    run: runCite,
  },
]

export const COMPUTE_TOOL_NAMES = COMPUTE_TOOLS.map((spec) => spec.name)

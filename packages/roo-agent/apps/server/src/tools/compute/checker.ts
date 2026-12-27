/**
 * The `code_check` tool: runs a solution against test cases and reports
 * pass/fail per case with expected vs actual output, time and peak memory.
 *
 * Flow per call:
 *   1. find the language's toolchain (toolchains.ts) or say it is missing;
 *   2. write the code into a fresh directory under the workspace's .check/,
 *      compiling it there for C, C++ and Java;
 *   3. run each test in its own confined process (confine.ts: no network,
 *      writes only to that directory) with a wall-time and a resident-memory
 *      limit, so an infinite loop or a runaway allocation fails one test
 *      instead of hanging the run;
 *   4. compare stdout (stdin tests) or the returned value (function tests,
 *      Python and JavaScript/TypeScript) with the expectation.
 * Stop kills the running test and ends the run.
 */

import { randomUUID } from 'node:crypto'
import { readFile, rm, stat } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { z } from 'zod/v4'
import {
  makeFolderWithoutLinks,
  readWithoutLinks,
  writeWithoutLinks,
} from '../filesystem/no-links'
import {
  resolveWorkspacePathFromRoot,
  resolveWorkspaceWritePathFromRoot,
} from '../filesystem/path-boundary'
import { sandboxPathResolver } from '../sandbox/operations'
import { ensureSandboxWorkspace } from '../sandbox/workspace'
import {
  type CompareMode,
  hasRoundedInteger,
  outputsMatch,
  preview,
  valuesMatch,
} from './check-compare'
import {
  buildComputeProfile,
  computeEnv,
  confinedArgv,
  type RunLimitedResult,
  readDenyRoots,
  realDir,
  runLimited,
  sandboxConfinementSupported,
} from './confine'
import { directPython, ensurePythonRuntime } from './python-runtime'
import {
  type ComputeContext,
  type ComputeToolResult,
  errorText,
  fail,
  requireConversation,
} from './result'
import { findBun, findClang, findJdk } from './toolchains'

export const LANGUAGES = [
  'python',
  'javascript',
  'typescript',
  'c',
  'cpp',
  'java',
] as const
export type CheckLanguage = (typeof LANGUAGES)[number]

const DEFAULT_TIME_MS = 2000
const MAX_TIME_MS = 60_000
const DEFAULT_MEMORY_MB = 512
const MAX_MEMORY_MB = 4096
const COMPILE_TIME_MS = 120_000
/** JVM heap is capped at the limit; the process also needs room for the VM. */
const JVM_OVERHEAD_MB = 256
/** Largest function-test result file the host will read back. */
const MAX_RESULT_FILE_BYTES = 16 * 1024 * 1024

export const codeCheckInput = z
  .object({
    language: z.enum(LANGUAGES),
    code: z
      .string()
      .max(500_000)
      .optional()
      .describe('The solution source. Give this or file.'),
    file: z
      .string()
      .optional()
      .describe(
        'A source file in the workspace instead of code (any path in Full access).',
      ),
    function: z
      .string()
      .optional()
      .describe(
        'Python/JavaScript/TypeScript: call this function for each test instead of feeding stdin, e.g. "two_sum" or "Solution.twoSum" (a method on a new instance).',
      ),
    tests: z
      .array(
        z
          .object({
            name: z.string().max(100).optional(),
            stdin: z
              .string()
              .max(1_000_000)
              .optional()
              .describe('stdin tests: input.'),
            expected_stdout: z
              .string()
              .max(1_000_000)
              .optional()
              .describe('stdin tests: the exact expected output.'),
            args: z
              .array(z.unknown())
              .optional()
              .describe('function tests: positional arguments (JSON).'),
            expected: z
              .unknown()
              .optional()
              .describe('function tests: the expected return value (JSON).'),
          })
          .strict(),
      )
      .min(1)
      .max(200),
    compare: z
      .enum(['exact', 'lines', 'tokens', 'float'])
      .optional()
      .describe(
        'stdout comparison: lines (default; ignores trailing spaces and final newlines), exact, tokens (any whitespace), float (tokens with numeric tolerance).',
      ),
    tolerance: z
      .number()
      .min(0)
      .max(1)
      .optional()
      .describe(
        'Absolute/relative tolerance for float comparison and fractional return values (default 1e-6).',
      ),
    unordered: z
      .boolean()
      .optional()
      .describe('function tests: the returned list may be in any order.'),
    time_limit_ms: z
      .number()
      .int()
      .min(10)
      .max(MAX_TIME_MS)
      .optional()
      .describe(`Per-test wall-time limit (default ${DEFAULT_TIME_MS}).`),
    memory_limit_mb: z
      .number()
      .int()
      .min(16)
      .max(MAX_MEMORY_MB)
      .optional()
      .describe(`Per-test memory limit (default ${DEFAULT_MEMORY_MB}).`),
  })
  .strict()

export type CodeCheckInput = z.infer<typeof codeCheckInput>

export function codeCheckDescription(confined: boolean): string {
  const limits = confined
    ? 'Each test runs confined (no network, writes only to a scratch folder in the workspace)'
    : "Each test runs in a scratch folder in the workspace but is not confined on this computer: the code has the user's own permissions, and outside Full access Roo asks the user once per task before it runs code. Every test has its own process,"
  return `Check code against test cases before submitting or presenting it: runs the solution once per test and reports PASS/FAIL per case with expected vs actual output, the error for crashes, and the time and peak memory used. Languages: python (Roo's managed Python with numpy/scipy/sympy/pandas), javascript and typescript (Bun), c and cpp (clang, when Apple's command line tools are installed), java (only when a JDK is installed); a missing toolchain is reported, not guessed around. Tests are either stdin/expected_stdout pairs, or for Python and JavaScript/TypeScript function calls (\`function\` plus args/expected per test, compared as JSON). ${limits} with a time limit (default ${DEFAULT_TIME_MS} ms) and memory limit (default ${DEFAULT_MEMORY_MB} MB), so infinite loops fail the test instead of hanging.`
}

export const CODE_CHECK_DESCRIPTION = codeCheckDescription(
  sandboxConfinementSupported(),
)

/** Runs the user's module, calls the target, writes the JSON result to a file. */
const PYTHON_HARNESS = `
import json, math, sys, time, types
spec = json.loads(sys.stdin.read())
sys.setrecursionlimit(max(sys.getrecursionlimit(), 100000))
module = types.ModuleType('__solution__')
module.__file__ = spec['file']
sys.modules['__solution__'] = module
ns = module.__dict__
with open(spec['file'], encoding='utf-8') as handle:
    exec(compile(handle.read(), spec['file'], 'exec'), ns)
target = spec['function']
if '.' in target:
    owner, method = target.split('.', 1)
    if owner not in ns:
        raise SystemExit('no class named %s in the code' % owner)
    fn = getattr(ns[owner](), method)
else:
    if target not in ns:
        raise SystemExit('no function named %s in the code' % target)
    fn = ns[target]

def norm(value):
    if isinstance(value, float):
        if math.isnan(value) or math.isinf(value):
            return str(value)
        return value
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, (list, tuple)):
        return [norm(v) for v in value]
    if isinstance(value, (set, frozenset)):
        return {'__roo_set__': [norm(v) for v in value]}
    if isinstance(value, dict):
        return {str(k): norm(v) for k, v in value.items()}
    if hasattr(value, 'tolist'):
        return norm(value.tolist())
    if hasattr(value, 'item'):
        return norm(value.item())
    return repr(value)

started = time.perf_counter()
result = fn(*spec['args'])
elapsed = (time.perf_counter() - started) * 1000
with open(spec['resultFile'], 'w', encoding='utf-8') as handle:
    json.dump({'value': norm(result), 'ms': elapsed}, handle)
`

function jsFooter(target: string): string {
  const [owner, method] = target.includes('.')
    ? target.split('.', 2)
    : [target, undefined]
  const pick = method
    ? `(() => { const C = ${owner}; const n = ${JSON.stringify(method)}; if (typeof C[n] === 'function') return C[n].bind(C); const o = new C(); return o[n].bind(o) })()`
    : owner
  return `\n;globalThis.__rooCheckTarget = (() => { try { return ${pick} } catch { return undefined } })();\n`
}

const JS_HARNESS = `
import { readFileSync, writeFileSync } from 'node:fs'
const spec = JSON.parse(readFileSync(0, 'utf8'))
const mod = await import(spec.file)
const name = spec.function.split('.')[0]
let fn = globalThis.__rooCheckTarget ?? mod[name] ?? mod.default?.[name] ?? (typeof mod.default === 'function' ? mod.default : undefined)
if (typeof fn !== 'function') { console.error('no function named ' + spec.function + ' in the code'); process.exit(3) }
const norm = (v) => {
  if (v === undefined) return null
  if (typeof v === 'number') return Number.isFinite(v) ? v : String(v)
  if (typeof v === 'bigint') return v.toString()
  if (v instanceof Set) return { __roo_set__: [...v].map(norm) }
  if (v instanceof Map) return Object.fromEntries([...v].map(([k, x]) => [String(k), norm(x)]))
  if (Array.isArray(v) || ArrayBuffer.isView(v)) return Array.from(v, norm)
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, norm(x)]))
  return v
}
const started = performance.now()
const result = await fn(...spec.args)
const ms = performance.now() - started
writeFileSync(spec.resultFile, JSON.stringify({ value: norm(result), ms }))
`

interface Prepared {
  /** argv for one test run. */
  argv: (input: TestCase) => string[]
  stdinFor: (input: TestCase, resultFile: string) => string
  memoryLimitBytes: number
  readable: string[]
  extraEnv?: Record<string, string>
}

type TestCase = CodeCheckInput['tests'][number]

type Status = 'PASS' | 'FAIL' | 'TLE' | 'MLE' | 'RE' | 'NOT RUN'

interface TestOutcome {
  status: Status
  ms?: number
  callMs?: number
  rssBytes?: number
  lines: string[]
}

export function missingToolchain(
  language: CheckLanguage,
  platform: NodeJS.Platform = process.platform,
): string {
  switch (language) {
    case 'c':
    case 'cpp':
      if (platform === 'win32') {
        return `${language === 'c' ? 'C' : 'C++'} is not available in code_check on Windows. Nothing was run.`
      }
      return `${language === 'c' ? 'C' : 'C++'} is unavailable on this Mac: no clang found (Apple's command line tools are not installed; the user can install them with "xcode-select --install"). Nothing was run.`
    case 'java':
      if (platform === 'win32') {
        return 'Java is unavailable: JAVA_HOME does not name a JDK. Nothing was run; the user would need to install a JDK (for example Temurin) and set JAVA_HOME.'
      }
      return 'Java is unavailable on this Mac: no JDK is installed (macOS only has the java launcher stub). Nothing was run; the user would need to install a JDK (for example Temurin, or "brew install openjdk").'
    default:
      return `${language} is unavailable: Bun was not found. Nothing was run.`
  }
}

function blankJavaNoise(code: string): string {
  return code.replace(
    /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"""[\s\S]*?"""|"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'/g,
    (match) => match.replace(/[^\n]/g, ' '),
  )
}

function matchingBrace(code: string, open: number): number {
  let depth = 0
  for (let i = open; i < code.length; i++) {
    if (code[i] === '{') depth++
    else if (code[i] === '}' && --depth === 0) return i
  }
  return code.length - 1
}

interface JavaClass {
  name: string
  isPublic: boolean
  hasMain: boolean
}

function javaClasses(clean: string): JavaClass[] {
  const classes: JavaClass[] = []
  const declaration = /\b(class|interface|enum|record)\s+([A-Za-z_$][\w$]*)/g
  let depth = 0
  let cursor = 0
  for (
    let match = declaration.exec(clean);
    match;
    match = declaration.exec(clean)
  ) {
    for (let i = cursor; i < match.index; i++) {
      if (clean[i] === '{') depth++
      else if (clean[i] === '}') depth--
    }
    cursor = match.index
    if (depth !== 0 || clean[match.index - 1] === '.') continue
    const open = clean.indexOf('{', declaration.lastIndex)
    if (open < 0) continue
    const start = Math.max(
      clean.lastIndexOf(';', match.index),
      clean.lastIndexOf('{', match.index),
      clean.lastIndexOf('}', match.index),
    )
    const end = matchingBrace(clean, open)
    let body = ''
    for (let i = open + 1, depth = 0; i < end; i++) {
      const ch = clean[i]
      if (ch === '{') {
        if (depth === 0) body += ';'
        depth++
      } else if (ch === '}') {
        depth--
      } else if (depth === 0) {
        body += ch
      }
    }
    classes.push({
      name: match[2],
      isPublic: /\bpublic\b/.test(clean.slice(start + 1, match.index)),
      hasMain: /\bstatic\b[^;{}]*\bvoid\s+main\s*\(/.test(body),
    })
  }
  return classes
}

function javaTarget(code: string): { file: string; className: string } {
  const clean = blankJavaNoise(code)
  const packageName =
    /\bpackage\s+([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*;/
      .exec(clean)?.[1]
      .replace(/\s+/g, '')
      .trim() ?? ''
  const classes = javaClasses(clean)
  const chosen =
    classes.find((item) => item.hasMain) ??
    classes.find((item) => item.isPublic) ??
    classes[0]
  const name = chosen?.name ?? 'Main'
  const fileBase = classes.find((item) => item.isPublic)?.name ?? name
  return {
    file: `${fileBase}.java`,
    className: packageName ? `${packageName}.${name}` : name,
  }
}

function sourceName(language: CheckLanguage, code: string): string {
  switch (language) {
    case 'python':
      return 'solution.py'
    case 'javascript':
      return 'solution.mjs'
    case 'typescript':
      return 'solution.ts'
    case 'c':
      return 'solution.c'
    case 'cpp':
      return 'solution.cpp'
    case 'java':
      return javaTarget(code).file
  }
}

/** A directory below a denied read root that a toolchain needs to stay readable. */
function toolchainDir(path: string): string {
  return realDir(dirname(dirname(path)))
}

async function compile(
  argv: string[],
  dir: string,
  readable: string[],
  ctx: ComputeContext,
): Promise<RunLimitedResult> {
  return runLimited({
    argv: confinedArgv(argv, profileFor(dir, readable, ctx)),
    cwd: dir,
    env: computeEnv({ workspace: dir }),
    timeLimitMs: COMPILE_TIME_MS,
    signal: ctx.signal,
    maxOutputBytes: 64 * 1024,
  })
}

function profileFor(
  dir: string,
  readable: string[],
  ctx: ComputeContext,
): string | undefined {
  if (!sandboxConfinementSupported()) return undefined
  return buildComputeProfile({
    writable: [dir],
    readable,
    denyReadUnder: readDenyRoots(ctx.fullAccess ?? false),
  })
}

function compileFailure(result: RunLimitedResult): string {
  const output = (result.stderr || result.stdout).trim()
  const kept = output.length > 6000 ? `${output.slice(0, 6000)}\n…` : output
  return `Compilation failed${result.timedOut ? ' (timed out)' : ''}:\n${kept}`
}

async function prepare(
  args: CodeCheckInput,
  code: string,
  dir: string,
  memoryMb: number,
  ctx: ComputeContext,
  notes: string[],
): Promise<Prepared | ComputeToolResult> {
  const language = args.language
  const target = language === 'java' ? javaTarget(code) : undefined
  const source = join(dir, target ? target.file : sourceName(language, code))
  const memoryLimitBytes = memoryMb * 1024 * 1024
  const stdinFor = (test: TestCase, resultFile: string) =>
    args.function
      ? JSON.stringify({
          file: source,
          function: args.function,
          args: test.args ?? [],
          resultFile,
        })
      : (test.stdin ?? '')

  if (language === 'python') {
    const runtime = await ensurePythonRuntime(ctx.signal)
    if (runtime.setupNote) notes.push(runtime.setupNote)
    await writeWithoutLinks(source, code)
    const harness = join(dir, 'harness.py')
    if (args.function) await writeWithoutLinks(harness, PYTHON_HARNESS)
    const python = await directPython(runtime)
    return {
      argv: () => [
        python.command,
        '-B',
        '-E',
        '-s',
        '-X',
        'utf8',
        args.function ? harness : source,
      ],
      stdinFor,
      memoryLimitBytes,
      readable: [realDir(runtime.runtimeDir)],
      extraEnv: { MPLBACKEND: 'Agg', ...python.env },
    }
  }

  if (language === 'javascript' || language === 'typescript') {
    const bun = findBun()
    if (!bun) return fail(missingToolchain(language))
    const body = args.function ? `${code}${jsFooter(args.function)}` : code
    await writeWithoutLinks(source, body)
    const harness = join(dir, 'harness.mjs')
    if (args.function) await writeWithoutLinks(harness, JS_HARNESS)
    return {
      argv: () => [bun, '--no-install', args.function ? harness : source],
      stdinFor,
      memoryLimitBytes,
      readable: [toolchainDir(bun)],
      // Bun would otherwise cache transpiled files under the home folder.
      extraEnv: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: '0', NO_COLOR: '1' },
    }
  }

  if (args.function) {
    return fail(
      `Function tests are supported for python, javascript and typescript; for ${language} use stdin/expected_stdout tests.`,
    )
  }

  if (language === 'c' || language === 'cpp') {
    const clang = findClang()
    if (!clang) return fail(missingToolchain(language))
    await writeWithoutLinks(source, code)
    const binary = join(dir, 'solution')
    const compiler = language === 'c' ? clang.cc : clang.cxx
    const std = language === 'c' ? '-std=c17' : '-std=c++20'
    const result = await compile(
      [
        compiler,
        std,
        '-O2',
        ...(clang.sdk ? ['-isysroot', clang.sdk] : []),
        '-o',
        binary,
        source,
        ...(language === 'c' ? ['-lm'] : []),
      ],
      dir,
      [],
      ctx,
    )
    if (result.exitCode !== 0) return fail(compileFailure(result))
    return { argv: () => [binary], stdinFor, memoryLimitBytes, readable: [] }
  }

  const jdk = findJdk()
  if (!jdk) return fail(missingToolchain('java'))
  await writeWithoutLinks(source, code)
  const jdkReadable = [realDir(jdk.home)]
  const result = await compile(
    [jdk.javac, '-encoding', 'UTF-8', '-d', dir, source],
    dir,
    jdkReadable,
    ctx,
  )
  if (result.exitCode !== 0) return fail(compileFailure(result))
  const className = target?.className ?? 'Main'
  return {
    argv: () => [
      jdk.java,
      `-Xmx${memoryMb}m`,
      '-Xss64m',
      '-cp',
      dir,
      className,
    ],
    stdinFor,
    memoryLimitBytes: (memoryMb + JVM_OVERHEAD_MB) * 1024 * 1024,
    readable: jdkReadable,
  }
}

function mb(bytes: number | undefined): string {
  return bytes === undefined ? '' : `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

async function parseFunctionResult(
  resultFile: string,
  stdout: string,
): Promise<
  { value: unknown; ms: number; printed: string } | 'too-large' | undefined
> {
  try {
    const info = await stat(resultFile)
    if (info.size > MAX_RESULT_FILE_BYTES) return 'too-large'
    const parsed = JSON.parse(
      (await readWithoutLinks(resultFile)).toString('utf-8'),
    ) as {
      value: unknown
      ms: number
    }
    return { ...parsed, printed: stdout.replace(/\n$/, '') }
  } catch {
    return undefined
  }
}

function stderrTail(text: string, lines = 12): string {
  return text.trim().split('\n').slice(-lines).join('\n')
}

/** Verdict for a function test from the harness result file. */
async function judgeFunction(
  test: TestCase,
  result: RunLimitedResult,
  args: CodeCheckInput,
  base: Pick<TestOutcome, 'ms' | 'rssBytes'>,
  tolerance: number,
  resultFile: string,
): Promise<TestOutcome> {
  const parsed = await parseFunctionResult(resultFile, result.stdout)
  await rm(resultFile, { force: true }).catch(() => {})
  if (parsed === 'too-large') {
    return {
      ...base,
      status: 'RE',
      lines: [
        `Return value is larger than ${MAX_RESULT_FILE_BYTES / (1024 * 1024)} MB.`,
      ],
    }
  }
  if (result.exitCode !== 0 || !parsed) {
    return {
      ...base,
      status: 'RE',
      lines: [
        `Exit code ${result.exitCode ?? result.signal}.`,
        stderrTail(result.stderr) || stderrTail(result.stdout),
      ].filter(Boolean),
    }
  }
  const pass = valuesMatch(
    test.expected,
    parsed.value,
    tolerance,
    args.unordered,
  )
  return {
    ...base,
    callMs: Math.round(parsed.ms * 100) / 100,
    status: pass ? 'PASS' : 'FAIL',
    lines: pass
      ? []
      : [
          `args:     ${preview(JSON.stringify(test.args ?? []))}`,
          `expected: ${preview(JSON.stringify(test.expected) ?? 'undefined')}`,
          `actual:   ${preview(JSON.stringify(parsed.value) ?? 'undefined')}`,
          ...(parsed.printed ? [`printed:  ${preview(parsed.printed)}`] : []),
        ],
  }
}

async function runTest(
  test: TestCase,
  prepared: Prepared,
  args: CodeCheckInput,
  dir: string,
  timeLimitMs: number,
  ctx: ComputeContext,
): Promise<TestOutcome> {
  const resultFile = join(dir, `result-${randomUUID()}.json`)
  const result = await runLimited({
    argv: confinedArgv(
      prepared.argv(test),
      profileFor(dir, prepared.readable, ctx),
    ),
    cwd: dir,
    env: computeEnv({ workspace: dir, extra: prepared.extraEnv }),
    stdin: prepared.stdinFor(test, resultFile),
    timeLimitMs,
    memoryLimitBytes: prepared.memoryLimitBytes,
    signal: ctx.signal,
  })
  const base = { ms: Math.round(result.wallMs), rssBytes: result.maxRssBytes }
  if (result.aborted)
    return { ...base, status: 'NOT RUN', lines: ['Stopped by the user.'] }
  if (result.timedOut) {
    return {
      ...base,
      status: 'TLE',
      lines: [`Killed after ${timeLimitMs} ms (time limit).`],
    }
  }
  if (result.memoryExceeded) {
    return {
      ...base,
      status: 'MLE',
      lines: [
        `Killed: used ${mb(result.maxRssBytes)}, over the ${mb(prepared.memoryLimitBytes)} limit.`,
      ],
    }
  }
  const tolerance = args.tolerance ?? 1e-6
  if (args.function)
    return judgeFunction(test, result, args, base, tolerance, resultFile)
  if (result.exitCode !== 0) {
    return {
      ...base,
      status: 'RE',
      lines: [
        `Exit code ${result.exitCode ?? result.signal}.`,
        ...(result.stdout ? [`stdout:   ${preview(result.stdout)}`] : []),
        stderrTail(result.stderr),
      ].filter(Boolean),
    }
  }
  const expected = test.expected_stdout ?? ''
  // Programs that print in text mode end lines with CRLF on Windows.
  const lines = (text: string) =>
    process.platform === 'win32' ? text.replace(/\r\n/g, '\n') : text
  const pass = outputsMatch(
    lines(expected),
    lines(result.stdout),
    (args.compare ?? 'lines') as CompareMode,
    tolerance,
  )
  return {
    ...base,
    status: pass ? 'PASS' : 'FAIL',
    lines: pass
      ? []
      : [
          ...(test.stdin !== undefined
            ? [`input:    ${preview(test.stdin)}`]
            : []),
          `expected: ${preview(expected)}`,
          `actual:   ${preview(result.stdout)}`,
          ...(result.stdoutTruncated ? ['(output truncated at 1 MB)'] : []),
          ...(result.stderr.trim()
            ? [`stderr:   ${preview(stderrTail(result.stderr, 5))}`]
            : []),
        ],
  }
}

/** The code to check: given in the call, or read from a workspace file. */
export async function loadCode(
  args: CodeCheckInput,
  workspace: string,
  ctx: ComputeContext,
): Promise<string> {
  if (args.code !== undefined && args.file !== undefined) {
    throw new Error('Give code or file, not both.')
  }
  if (args.code !== undefined) return args.code
  if (!args.file) throw new Error('code_check needs code or file.')
  const anywhere = sandboxPathResolver({ fullAccess: ctx.fullAccess })
  if (anywhere) return readFile(await anywhere(workspace, args.file), 'utf-8')
  const path = await resolveWorkspacePathFromRoot(workspace, args.file)
  return (await readWithoutLinks(path)).toString('utf-8')
}

export async function runCodeCheck(
  args: CodeCheckInput,
  ctx: ComputeContext,
): Promise<ComputeToolResult> {
  const started = Date.now()
  let dir: string | undefined
  try {
    const conversationId = requireConversation(ctx)
    const workspace = await ensureSandboxWorkspace(conversationId)
    const code = await loadCode(args, workspace, ctx)
    if (
      args.function &&
      !/^[A-Za-z_$][\w$]*(\.[A-Za-z_$][\w$]*)?$/.test(args.function)
    ) {
      return fail('function must be a name like "solve" or "Solution.solve".')
    }
    const functionMode = !!args.function
    const misfit = args.tests.findIndex((test) =>
      functionMode
        ? test.stdin !== undefined || test.expected_stdout !== undefined
        : test.args !== undefined || test.expected !== undefined,
    )
    if (misfit >= 0) {
      return fail(
        functionMode
          ? `Test ${misfit + 1} has stdin/expected_stdout, but function tests use args/expected.`
          : `Test ${misfit + 1} has args/expected; set \`function\` for function tests, or use stdin/expected_stdout.`,
      )
    }
    dir = await resolveWorkspaceWritePathFromRoot(
      workspace,
      join('.check', randomUUID()),
    )
    await makeFolderWithoutLinks(join(dir, '.tmp'))
    const notes: string[] = []
    const rounded = args.tests.flatMap((test, index) =>
      hasRoundedInteger([test.args, test.expected]) ? [index + 1] : [],
    )
    if (rounded.length > 0) {
      notes.push(
        `Not an exact check for test ${rounded.join(', ')}: whole numbers above ${Number.MAX_SAFE_INTEGER} lose their last digits in args and expected, so a slightly wrong answer can pass and a right one can fail. For an exact check use a stdin test, or pass and return such numbers as strings.`,
      )
    }
    const timeLimitMs = args.time_limit_ms ?? DEFAULT_TIME_MS
    const memoryMb = args.memory_limit_mb ?? DEFAULT_MEMORY_MB
    // Messages name files relative to the scratch folder, not by full path.
    const scratch = `${dir}/`
    const relativize = (text: string) => text.split(scratch).join('')
    const prepared = await prepare(args, code, dir, memoryMb, ctx, notes)
    if ('text' in prepared) {
      return {
        ...prepared,
        text: relativize([...notes, prepared.text].join('\n\n')),
      }
    }
    const outcomes: TestOutcome[] = []
    for (const test of args.tests) {
      const budgetLeft =
        ctx.callBudgetMs !== undefined
          ? ctx.callBudgetMs - (Date.now() - started)
          : undefined
      if (
        ctx.signal?.aborted ||
        (budgetLeft !== undefined && budgetLeft < timeLimitMs + 1000)
      ) {
        outcomes.push({
          status: 'NOT RUN',
          lines: [
            ctx.signal?.aborted
              ? 'Stopped by the user.'
              : 'Out of time for this call; check the remaining tests in another call.',
          ],
        })
        continue
      }
      outcomes.push(await runTest(test, prepared, args, dir, timeLimitMs, ctx))
    }
    const passed = outcomes.filter(
      (outcome) => outcome.status === 'PASS',
    ).length
    const header = `${args.language}: ${passed}/${outcomes.length} tests passed (limits per test: ${timeLimitMs} ms, ${memoryMb} MB${sandboxConfinementSupported() ? '; confined, no network' : '; NOT confined: confinement is macOS-only'}).`
    const body = outcomes.map((outcome, index) => {
      const test = args.tests[index]
      const label = `test ${index + 1}${test.name ? ` "${test.name}"` : ''}`
      const time = outcome.ms !== undefined ? `${outcome.ms} ms` : ''
      const call =
        outcome.callMs !== undefined ? ` (call ${outcome.callMs} ms)` : ''
      const mem =
        outcome.rssBytes !== undefined ? `, ${mb(outcome.rssBytes)}` : ''
      const head = `${outcome.status.padEnd(4)} ${label}${time ? ` — ${time}${call}${mem}` : ''}`
      return [
        head,
        ...outcome.lines.map((line) => `    ${line.replace(/\n/g, '\n    ')}`),
      ].join('\n')
    })
    return {
      text: relativize(
        [
          ...notes,
          header,
          body.join('\n'),
          'Times are wall-clock and include interpreter or VM startup; for function tests "call" is the function alone.',
        ].join('\n\n'),
      ),
    }
  } catch (error) {
    return fail(errorText(error))
  } finally {
    if (dir) await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/**
 * Integration tests against the real managed Python runtime.
 *
 * They run when ROO_PYTHON_DIR points at a runtime directory (set up on the
 * first run if empty, which downloads about 90 MB with uv), or when
 * ROO_COMPUTE_INTEGRATION=1 and uv is found (ROO_UV_PATH or the usual
 * paths), in which case each run sets up a fresh runtime in the test's
 * temp ROO_DIR. Otherwise they are skipped, so a plain test run never
 * downloads anything.
 */

import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { runCodeCheck } from '../../../src/tools/compute/checker'
import { sandboxConfinementSupported } from '../../../src/tools/compute/confine'
import { stopAllKernels } from '../../../src/tools/compute/kernel'
import { runMath } from '../../../src/tools/compute/math-tool'
import { runPlot } from '../../../src/tools/compute/plot-tool'
import {
  ensurePythonRuntime,
  PYTHON_DIR_ENV,
  resolveUv,
} from '../../../src/tools/compute/python-runtime'
import { runPython } from '../../../src/tools/compute/python-tool'
import {
  findBun,
  findClang,
  findJdk,
} from '../../../src/tools/compute/toolchains'
import { sandboxWorkspacePath } from '../../../src/tools/sandbox/workspace'

const available =
  !!process.env[PYTHON_DIR_ENV] ||
  (process.env.ROO_COMPUTE_INTEGRATION === '1' && !!resolveUv())
const isMac = sandboxConfinementSupported()
const SETUP_TIMEOUT_MS = 10 * 60 * 1000

describe.skipIf(!available)('python tool (real runtime)', () => {
  const ctx = { conversationId: `py-${randomUUID()}` }

  beforeAll(async () => {
    await ensurePythonRuntime()
  }, SETUP_TIMEOUT_MS)
  afterAll(() => stopAllKernels())

  it('keeps state between calls and returns the last expression', async () => {
    expect(
      (await runPython({ code: 'x = 20\nprint("hi")' }, ctx)).text,
    ).toContain('Output:\nhi')
    const result = await runPython({ code: 'x + 22' }, ctx)
    expect(result.isError).toBeUndefined()
    expect(result.text).toContain('Result:\n42')
  })

  it('returns tracebacks, sympy LaTeX and figures', async () => {
    const error = await runPython({ code: '1/0' }, ctx)
    expect(error.isError).toBe(true)
    expect(error.text).toContain('ZeroDivisionError')
    const symbolic = await runPython(
      { code: 'import sympy as sp\nsp.Rational(1, 3) + sp.sqrt(2)' },
      ctx,
    )
    expect(symbolic.text).toContain('LaTeX: \\frac{1}{3} + \\sqrt{2}')
    const figure = await runPython(
      {
        code: 'import matplotlib.pyplot as plt\nplt.plot([1, 4, 9])\nplt.title("t")',
      },
      ctx,
    )
    expect(figure.text).toMatch(
      /Figures \(saved in the workspace\): figures\/figure-\d+\.png/,
    )
    expect(figure.images?.[0]?.mimeType).toBe('image/png')
  })

  it('keeps earlier figures after the session is restarted', async () => {
    const conversation = { conversationId: `fig-${randomUUID()}` }
    const draw = (title: string, values: string) =>
      runPython(
        {
          code: `import matplotlib.pyplot as plt\nplt.figure()\nplt.title(${JSON.stringify(title)})\nplt.plot([${values}])`,
        },
        conversation,
      )
    const first = await draw('FIRST', '1, 2')
    const firstPath = /figures\/figure-\d+\.png/.exec(first.text)?.[0]
    expect(firstPath).toBeDefined()
    const workspace = sandboxWorkspacePath(conversation.conversationId)
    const firstBytes = readFileSync(join(workspace, firstPath ?? ''))
    await runPython({ action: 'restart' }, conversation)
    const second = await draw('SECOND', '3, 4')
    const secondPath = /figures\/figure-\d+\.png/.exec(second.text)?.[0]
    expect(secondPath).toBeDefined()
    expect(secondPath).not.toBe(firstPath)
    expect(
      readFileSync(join(workspace, firstPath ?? '')).equals(firstBytes),
    ).toBe(true)
    expect(existsSync(join(workspace, secondPath ?? ''))).toBe(true)
  }, 60_000)

  it('does not let code read the request pipe', async () => {
    const result = await runPython({ code: 'input()' }, ctx)
    expect(result.text).toContain('EOFError')
  })

  it.skipIf(!isMac)('confines writes, network and home reads', async () => {
    const write = await runPython(
      { code: 'open("/private/tmp/roo-compute-escape.txt", "w")' },
      ctx,
    )
    expect(write.text).toContain('PermissionError')
    const home = await runPython(
      { code: 'import os\nos.listdir(os.path.expanduser("~"))' },
      ctx,
    )
    expect(home.text).toContain('PermissionError')
    // Copies of the user's files from there could be uploaded as its own.
    for (const place of ['/Volumes', '/tmp']) {
      const other = await runPython(
        { code: `import os\nos.listdir("${place}")` },
        ctx,
      )
      expect(other.text).toContain('PermissionError')
    }
    const net = await runPython(
      {
        code: 'import socket\nsocket.create_connection(("1.1.1.1", 443), timeout=3)',
      },
      ctx,
    )
    expect(net.isError).toBe(true)
    const inWorkspace = await runPython(
      { code: 'open("ok.txt", "w").write("ok")' },
      ctx,
    )
    expect(inWorkspace.text).toContain('Result:\n2')
  })

  it.skipIf(!isMac)('lifts only the read limit in Full access', async () => {
    const full = { ...ctx, fullAccess: true }
    const home = await runPython(
      { code: 'import os\nlen(os.listdir(os.path.expanduser("~"))) >= 0' },
      full,
    )
    expect(home.text).toContain('access mode changed')
    expect(home.text).toContain('Result:\nTrue')
    const write = await runPython(
      { code: 'open("/private/tmp/roo-compute-escape.txt", "w")' },
      full,
    )
    expect(write.text).toContain('PermissionError')
  })

  it('hands back before the call budget and collects the result with wait', async () => {
    const conversation = { conversationId: `py-${randomUUID()}` }
    const started = await runPython(
      { code: 'import time\ntime.sleep(1.5)\n6 * 7' },
      { ...conversation, callBudgetMs: 300 },
    )
    expect(started.text).toContain('Still running')
    const busy = await runPython({ code: '1' }, conversation)
    expect(busy.isError).toBe(true)
    const waited = await runPython({ action: 'wait' }, conversation)
    expect(waited.text).toContain('Result:\n42')
  })

  it('kills the session on Stop', async () => {
    const conversation = { conversationId: `py-${randomUUID()}` }
    await runPython({ code: 'kept = 1' }, conversation)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 300)
    const stopped = await runPython(
      { code: 'while True:\n    pass' },
      { ...conversation, signal: controller.signal },
    )
    expect(stopped.isError).toBe(true)
    expect(stopped.text).toContain('Stopped by the user')
    const after = await runPython({ code: "'kept' in globals()" }, conversation)
    expect(after.text).toContain('Result:\nFalse')
  })

  it('restarts on request', async () => {
    const conversation = { conversationId: `py-${randomUUID()}` }
    await runPython({ code: 'y = 1' }, conversation)
    expect(
      (await runPython({ action: 'restart' }, conversation)).text,
    ).toContain('Ended')
    const after = await runPython({ code: 'y' }, conversation)
    expect(after.text).toContain('NameError')
  })

  it('refuses install requests that are not plain package names', async () => {
    const result = await runPython(
      { action: 'install', packages: ['--index-url=http://x'] },
      ctx,
    )
    expect(result.isError).toBe(true)
  })
})

describe.skipIf(!available)('code_check (real toolchains)', () => {
  const ctx = { conversationId: `check-${randomUUID()}` }

  beforeAll(async () => {
    await ensurePythonRuntime()
  }, SETUP_TIMEOUT_MS)

  it('reports pass, fail and runtime errors for stdin tests', async () => {
    const result = await runCodeCheck(
      {
        language: 'python',
        code: 'a, b = map(int, input().split())\nprint(a + b)',
        tests: [
          { stdin: '1 2\n', expected_stdout: '3\n' },
          { name: 'wrong', stdin: '2 2', expected_stdout: '5' },
          { stdin: 'x', expected_stdout: '1' },
        ],
      },
      ctx,
    )
    expect(result.text).toContain('python: 1/3 tests passed')
    expect(result.text).toMatch(/PASS test 1/)
    expect(result.text).toMatch(
      /FAIL test 2 "wrong"[\s\S]*expected: "5"[\s\S]*actual: {3}"4\\n"/,
    )
    expect(result.text).toMatch(/RE {3}test 3[\s\S]*ValueError/)
  })

  it('calls functions and methods and compares JSON results', async () => {
    const result = await runCodeCheck(
      {
        language: 'python',
        function: 'Solution.twoSum',
        code: 'class Solution:\n    def twoSum(self, nums, target):\n        seen = {}\n        for i, n in enumerate(nums):\n            if target - n in seen:\n                return [seen[target - n], i]\n            seen[n] = i',
        tests: [
          { args: [[2, 7, 11, 15], 9], expected: [0, 1] },
          { args: [[3, 2, 4], 6], expected: [2, 1] },
        ],
        unordered: true,
      },
      ctx,
    )
    expect(result.text).toContain('2/2 tests passed')
  })

  it('compares returned sets without order, also inside objects', async () => {
    const python = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'def f(a):\n    return set(a)',
        tests: [{ args: [[1, 2, 10]], expected: [1, 2, 10] }],
      },
      ctx,
    )
    expect(python.text).toContain('1/1 tests passed')
    const nested = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'def f(a):\n    return {"k": set(a)}',
        tests: [{ args: [[1, 2, 10]], expected: { k: [1, 2, 10] } }],
      },
      ctx,
    )
    expect(nested.text).toContain('1/1 tests passed')
    const js = await runCodeCheck(
      {
        language: 'javascript',
        function: 'f',
        code: 'function f(a) { return { k: new Set(a) } }',
        tests: [{ args: [[1, 2, 10]], expected: { k: [1, 2, 10] } }],
      },
      ctx,
    )
    expect(js.text).toContain('1/1 tests passed')
  })

  it('supports dataclasses with postponed annotations', async () => {
    const future = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'from __future__ import annotations\nfrom dataclasses import dataclass\n@dataclass\nclass P:\n    x: int\ndef f(a):\n    return P(a).x',
        tests: [{ args: [3], expected: 3 }],
      },
      ctx,
    )
    expect(future.text).toContain('1/1 tests passed')
    const quoted = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: "from dataclasses import dataclass\n@dataclass\nclass P:\n    x: 'int'\ndef f(a):\n    return P(a).x",
        tests: [{ args: [3], expected: 3 }],
      },
      ctx,
    )
    expect(quoted.text).toContain('1/1 tests passed')
  })

  it('handles large return values and more than 1 MB of output', async () => {
    const big = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'def f(n):\n    return list(range(n))',
        tests: [
          {
            args: [180000],
            expected: Array.from({ length: 180000 }, (_, index) => index),
          },
        ],
      },
      ctx,
    )
    expect(big.text).toContain('1/1 tests passed')
    const noisy = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'def f():\n    print("line\\n" * 300000)\n    return 1',
        tests: [{ args: [], expected: 1 }],
      },
      ctx,
    )
    expect(noisy.text).toContain('1/1 tests passed')
    const oversized = await runCodeCheck(
      {
        language: 'python',
        function: 'f',
        code: 'def f():\n    return "x" * (17 * 1024 * 1024)',
        tests: [{ args: [], expected: 'x' }],
      },
      ctx,
    )
    expect(oversized.text).toContain('0/1 tests passed')
    expect(oversized.text).toContain('larger than 16 MB')
  }, 20_000)

  it('stops infinite loops and memory hogs at their limits', async () => {
    const result = await runCodeCheck(
      {
        language: 'python',
        code: 'import sys\nif sys.stdin.read() == "loop":\n    while True: pass\nx = bytearray(700 * 1024 * 1024)\nprint(len(x))',
        tests: [
          { stdin: 'loop', expected_stdout: '' },
          { stdin: 'mem', expected_stdout: '' },
        ],
        time_limit_ms: 1000,
        memory_limit_mb: 200,
      },
      ctx,
    )
    expect(result.text).toMatch(/TLE {2}test 1/)
    expect(result.text).toMatch(/MLE {2}test 2/)
  }, 20_000)

  it.skipIf(!findBun())('runs JavaScript and TypeScript', async () => {
    const js = await runCodeCheck(
      {
        language: 'javascript',
        function: 'add',
        code: 'function add(a, b) { return a + b }',
        tests: [{ args: [0.1, 0.2], expected: 0.3 }],
      },
      ctx,
    )
    expect(js.text).toContain('1/1 tests passed')
    const ts = await runCodeCheck(
      {
        language: 'typescript',
        code: 'const n: number = Number((await Bun.stdin.text()).trim())\nconsole.log(n * 2)',
        tests: [{ stdin: '21', expected_stdout: '42' }],
      },
      ctx,
    )
    expect(ts.text).toContain('1/1 tests passed')
  })

  it.skipIf(!findClang())('compiles and runs C and C++', async () => {
    const c = await runCodeCheck(
      {
        language: 'c',
        code: '#include <stdio.h>\nint main(void){int a,b;scanf("%d %d",&a,&b);printf("%d\\n",a*b);return 0;}',
        tests: [{ stdin: '6 7', expected_stdout: '42' }],
      },
      ctx,
    )
    expect(c.text).toContain('1/1 tests passed')
    const broken = await runCodeCheck(
      {
        language: 'cpp',
        code: 'int main( {',
        tests: [{ stdin: '', expected_stdout: '' }],
      },
      ctx,
    )
    expect(broken.isError).toBe(true)
    expect(broken.text).toContain('Compilation failed')
  })

  it.skipIf(!!findJdk())(
    'says plainly when Java is not installed',
    async () => {
      const result = await runCodeCheck(
        {
          language: 'java',
          code: 'public class Main { public static void main(String[] a) {} }',
          tests: [{ stdin: '', expected_stdout: '' }],
        },
        ctx,
      )
      expect(result.isError).toBe(true)
      // The rest of the message differs per system.
      expect(result.text).toContain('Java is unavailable')
      expect(result.text).toContain('would need to install a JDK')
    },
  )
})

// Java needs only a JDK, not the Python runtime.
const jdk = findJdk()

describe.skipIf(!jdk)('code_check java (real JDK)', () => {
  const ctx = { conversationId: `java-${randomUUID()}` }
  const sum =
    'import java.util.*;\npublic class Main { public static void main(String[] a) { Scanner s = new Scanner(System.in); int x = s.nextInt(), y = s.nextInt(); System.out.println(x + y); } }'

  it('never uses the /usr/bin launcher stubs', () => {
    expect(jdk?.java.startsWith('/usr/bin/')).toBe(false)
    expect(jdk?.javac.startsWith('/usr/bin/')).toBe(false)
  })

  it('finds and runs the main class in a package or without public', async () => {
    const simple = await runCodeCheck(
      {
        language: 'java',
        code: 'class Solution { public static void main(String[] a) { System.out.println("hi"); } }',
        tests: [{ expected_stdout: 'hi' }],
      },
      ctx,
    )
    expect(simple.text).toContain('1/1 tests passed')
    const packaged = await runCodeCheck(
      {
        language: 'java',
        code: 'package demo;\npublic class Main { public static void main(String[] a) { System.out.println("hi"); } }',
        tests: [{ expected_stdout: 'hi' }],
      },
      ctx,
    )
    expect(packaged.text).toContain('1/1 tests passed')
    const commented = await runCodeCheck(
      {
        language: 'java',
        code: '// public class Fake\n/* public class AlsoFake */\npublic class Main { public static void main(String[] a) { System.out.println("ok"); } }',
        tests: [{ expected_stdout: 'ok' }],
      },
      ctx,
    )
    expect(commented.text).toContain('1/1 tests passed')
  }, 30_000)

  it('reports pass, fail and runtime exceptions', async () => {
    const result = await runCodeCheck(
      {
        language: 'java',
        code: sum,
        tests: [
          { stdin: '1 2', expected_stdout: '3' },
          { name: 'wrong', stdin: '2 2', expected_stdout: '5' },
          { stdin: 'x', expected_stdout: '1' },
        ],
      },
      ctx,
    )
    expect(result.text).toContain('java: 1/3 tests passed')
    expect(result.text).toMatch(/PASS test 1/)
    expect(result.text).toMatch(
      /FAIL test 2 "wrong"[\s\S]*expected: "5"[\s\S]*actual: {3}"4\\n"/,
    )
    expect(result.text).toMatch(/RE {3}test 3[\s\S]*InputMismatchException/)
  }, 30_000)

  it('reports compile errors', async () => {
    const result = await runCodeCheck(
      {
        language: 'java',
        code: 'public class Main { public static void main(String[] a) { int x = "s"; } }',
        tests: [{ stdin: '', expected_stdout: '' }],
      },
      ctx,
    )
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Compilation failed')
    expect(result.text).toContain('incompatible types')
  }, 30_000)

  it('stops an infinite loop at the time limit', async () => {
    const result = await runCodeCheck(
      {
        language: 'java',
        code: 'public class Loop { public static void main(String[] a) { long x = 0; while (true) { x++; } } }',
        tests: [{ stdin: '', expected_stdout: '' }],
        time_limit_ms: 1500,
      },
      ctx,
    )
    expect(result.text).toMatch(/TLE {2}test 1/)
  }, 30_000)

  it.skipIf(!isMac)(
    'runs confined: no network, no writes outside the workspace',
    async () => {
      const result = await runCodeCheck(
        {
          language: 'java',
          code: 'public class Main { public static void main(String[] a) { try { new java.net.Socket("1.1.1.1", 443); System.out.println("net ok"); } catch (Exception e) { System.out.println("net denied"); } try { new java.io.FileWriter("/private/tmp/roo-java-escape.txt").close(); System.out.println("write ok"); } catch (Exception e) { System.out.println("write denied"); } } }',
          tests: [{ stdin: '', expected_stdout: 'net denied\nwrite denied' }],
        },
        ctx,
      )
      expect(result.text).toContain('1/1 tests passed')
    },
    30_000,
  )
})

describe.skipIf(!available)('math and plot (real runtime)', () => {
  const ctx = { conversationId: `sci-${randomUUID()}` }

  beforeAll(async () => {
    await ensurePythonRuntime()
  }, SETUP_TIMEOUT_MS)

  it('solves exactly and returns LaTeX', async () => {
    const solved = await runMath(
      { action: 'solve', expr: 'x^2 - 5x + 6 = 0' },
      ctx,
    )
    expect(solved.text).toContain('x = 2\nx = 3')
    const integral = await runMath(
      {
        action: 'integrate',
        expr: 'exp(-x^2)',
        var: 'x',
        lower: '-oo',
        upper: 'oo',
      },
      ctx,
    )
    expect(integral.text).toContain('sqrt(pi)')
    expect(integral.text).toContain('LaTeX: \\sqrt{\\pi}')
  })

  const firstLine = async (args: Parameters<typeof runMath>[0]) =>
    (await runMath(args, ctx)).text.split('\n')[0]

  it('reads x1, v0 and words as names, not as products of letters', async () => {
    const answers = await Promise.all([
      firstLine({ action: 'simplify', expr: 'x1 + x2' }),
      firstLine({ action: 'solve', expr: 'P1*V1 = P2*V2', var: 'V2' }),
      firstLine({ action: 'evaluate', expr: 'v0*t', subs: { v0: 3, t: 2 } }),
      firstLine({ action: 'solve', expr: 'speed = dist/time', var: 'time' }),
      firstLine({ action: 'diff', expr: 'rate*t^2', var: 't' }),
      firstLine({ action: 'evaluate', expr: 'E*2', subs: { E: 5 } }),
      firstLine({ action: 'simplify', expr: 'N*k + gamma' }),
      firstLine({ action: 'diff', expr: 'a1x + a2x^2', var: 'x' }),
      firstLine({
        action: 'solve',
        expr: 'a1x+b1y=c1; a2x+b2y=c2',
        var: 'x,y',
      }),
    ])
    expect(answers).toEqual([
      'x1 + x2',
      'V2 = P1*V1/P2',
      '6 = 6.00000000000000',
      'time = dist/speed',
      '2*rate*t',
      '10 = 10.0000000000000',
      'N*k + gamma',
      'a1 + 2*a2*x',
      'x = (-b1*c2 + b2*c1)/(a1*b2 - a2*b1), y = (a1*c2 - a2*c1)/(a1*b2 - a2*b1)',
    ])
  }, 60_000)

  it('still reads letters written together as a product', async () => {
    const answers = await Promise.all([
      firstLine({ action: 'diff', expr: 'xyz + mgh', var: 'x' }),
      firstLine({ action: 'simplify', expr: 'sin x + 2x(x+1)' }),
      firstLine({ action: 'diff', expr: 'e^(ikx)', var: 'x' }),
      firstLine({ action: 'diff', expr: 'e^(-iwt)', var: 't' }),
      firstLine({ action: 'series', expr: 'e^(iax)', var: 'x', order: 3 }),
      firstLine({ action: 'diff', expr: 'kxe^x', var: 'x' }),
      firstLine({ action: 'diff', expr: 'xxy', var: 'x' }),
      firstLine({ action: 'diff', expr: 'mad', var: 'a' }),
    ])
    expect(answers).toEqual([
      'y*z',
      '2*x*(x + 1) + sin(x)',
      'I*k*exp(I*k*x)',
      '-I*w*exp(-I*t*w)',
      '1 + I*a*x - a**2*x**2/2 + O(x**3)',
      'k*(x + 1)*exp(x)',
      '2*x*y',
      'd*m',
    ])
  }, 60_000)

  it('leaves method calls alone', async () => {
    const answers = await Promise.all(
      [
        '(x^2+x).subs(x,2)',
        'Sum(1/n^2,(n,1,oo)).doit()',
        'Integral(x^2,(x,0,1)).doit()',
        'Matrix([[1,2],[3,4]]).norm()',
        'Matrix([1,2,3]).dot(Matrix([4,5,6]))',
        'factorial(5).rewrite(gamma)',
      ].map((expr) => firstLine({ action: 'evaluate', expr })),
    )
    expect(answers.map((answer) => answer.split(' = ')[0])).toEqual([
      '6',
      'pi**2/6',
      '1/3',
      'sqrt(30)',
      '32',
      '120',
    ])
  }, 60_000)

  it('knows log10 and arcsin, and says when it does not know a function', async () => {
    const evaluate = (expr: string) =>
      runMath({ action: 'evaluate', expr }, ctx)
    expect((await evaluate('log10(1000)')).text).toStartWith('3 =')
    expect((await evaluate('arcsin(1)')).text).toStartWith('pi/2 =')
    const unknown = await evaluate('mode(7, 3)')
    expect(unknown.isError).toBe(true)
    expect(unknown.text).toContain('unknown function mode')
    const glued = await evaluate('sin2x')
    expect(glued.isError).toBe(true)
    expect(glued.text).toContain('write sin(2x)')
    expect((await evaluate('masin(x)')).isError).toBe(true)
  }, 60_000)

  it('reads the signs of printed math', async () => {
    const evaluate = (expr: string) => firstLine({ action: 'evaluate', expr })
    expect(
      await firstLine({ action: 'solve', expr: '2x − 4 = 0', var: 'x' }),
    ).toBe('x = 2')
    expect(await firstLine({ action: 'solve', expr: 'x ≤ 3' })).toContain(
      'x <= 3',
    )
    expect(await evaluate('5 − 3 × 4 ÷ 2')).toContain('-1 = ')
    expect(await evaluate('2π')).toContain('2*pi = 6.28318')
    expect(await evaluate('3² + √4')).toContain('11 = ')
    expect(await evaluate('√2x')).toContain('unclear root')
    expect(await evaluate('e²ˣ')).toContain('raised characters')
  }, 60_000)

  it('says how it read a word, and that I is the imaginary unit', async () => {
    const word = await runMath(
      { action: 'diff', expr: 'rate*t', var: 't' },
      ctx,
    )
    expect(word.text).toContain('read as one variable each: rate')
    const ohm = await runMath(
      { action: 'solve', expr: 'V = I*R', var: 'R' },
      ctx,
    )
    expect(ohm.text).toContain('I was read as the imaginary unit')
  }, 60_000)

  it('tells an equation that is always true from one without a solution', async () => {
    const solve = async (expr: string) =>
      (await runMath({ action: 'solve', expr }, ctx)).text
    for (const expr of [
      'x = x',
      '2(x+1) = 2x + 2',
      '(x+1)^2 = x^2+2x+1',
      // Without an equals sign: the expression is set to 0.
      'sin(x)^2 + cos(x)^2 - 1',
      '(x+1)^2 - x^2 - 2x - 1',
      '(x+y)^2 - x^2 - 2x*y - y^2',
    ]) {
      expect([expr, await solve(expr)]).toEqual([
        expr,
        expect.stringMatching(/^True for every value/),
      ])
    }
    expect(await solve('x + 1 = x')).toContain('No solution found')
    expect(await solve('x = x; y = 2')).toStartWith('y = 2')
    // Not true for x = 1, and not for negative x.
    for (const expr of [
      '(x^2-1)/(x-1) = x+1',
      'sqrt(x^2) = x',
      'sqrt(x^2) - x',
    ]) {
      const answer = await runMath({ action: 'solve', expr }, ctx)
      expect(answer.isError).toBeUndefined()
      expect(answer.text).not.toContain('True for every value')
    }
    expect(await solve('5')).toContain('No solution found')
  }, 60_000)

  it('finds the solutions of a system that have no formula', async () => {
    const solve = async (expr: string) =>
      (await runMath({ action: 'solve', expr }, ctx)).text
    const shifted = await solve('x^7 = 5; y = x + 1')
    expect(shifted).toContain('x = 5**(1/7), y = 1 + 5**(1/7)')
    expect(shifted).toContain('x ≈ 1.258')
    expect(await solve('x^5 - x + 1 = 0; y = 2x')).toContain(
      'x = -1.16730397826142, y = -2.33460795652284',
    )
    expect(await solve('P = 1000; F = 1500; F = P*(1+r)^7')).toContain(
      'r = 0.0596340226670484',
    )
    expect(await solve('x^3 + y^3 + x = 2; x^2*y + y^5 = 1')).toContain(
      'x = 0.831605198802516, y = 0.840273869884963',
    )
    for (const none of ['x + y = 1; x + y = 2', 'exp(x) = 0; y = x'])
      expect(await solve(none)).toContain('No solution found.')
  }, 60_000)

  it('gives decimals for one equation without a formula', async () => {
    const solve = async (expr: string) =>
      (await runMath({ action: 'solve', expr }, ctx)).text
    expect(await solve('x^5 - x + 1 = 0')).toContain('x = -1.16730397826142\n')
    expect(await solve('(1+r)^10 = 2')).toContain('r ≈ 0.0717734625362932')
  }, 60_000)

  it('does not simplify a long equation that it can solve', async () => {
    const terms = [1, 2, 3, 4, 5].map(
      (n) => `sin(${n}*x)*cos(${n + 1}*w)/(x+${n})`,
    )
    const solved = await runMath(
      { action: 'solve', expr: `z = ${terms.join(' + ')}`, var: 'z' },
      ctx,
    )
    expect(solved.text).toStartWith('z = ')
  }, 20_000)

  it('says that a periodic equation has more solutions than it lists', async () => {
    const more = async (expr: string, variable?: string) =>
      (
        await runMath({ action: 'solve', expr, var: variable }, ctx)
      ).text.includes('there are more')
    for (const expr of [
      'sin(x) = 1/2',
      'sin(pi*x) = 1/2',
      'sin(x) = 1/2; y = 2x',
      'v*cos(a)*t = 10; v*sin(a)*t - 4.9*t^2 = 0; v = 20',
      '1.3e12*sin(x) = 5.1e11',
      'y = A*sin(w*t); A = 1e-10; w = 3e15; y = 5e-11',
      '5*(sin(2*x+0.3) - 1) = 0',
    ]) {
      expect([expr, await more(expr)]).toEqual([expr, true])
    }
    for (const expr of [
      'x^2 = 4',
      'y = sin(x)',
      'x = pi/6; y = 2sin(x)',
      'sin(x)^2 + cos(x)^2 = x',
      'a = g*sin(theta); g = 9.8; theta = pi/6',
      // One period further on is a tiny step here, but not the same value.
      'y = A*sin(w*t); A = 2; w = 3e15; t = 1e-15',
      'q = C*V; q = 1e-9; C = 1e-10; y = sin(V)',
      'V = U*sin(2*pi*f*t); U = 5; f = 2.4e9; t = 1',
    ]) {
      expect([expr, await more(expr)]).toEqual([expr, false])
    }
    expect(await more('F = m*g*sin(theta)', 'theta')).toBe(true)
    expect(await more('y*sin(2) = 1', 'y')).toBe(false)
  }, 60_000)

  it('says so too when another equation uses the angle', async () => {
    const more = async (expr: string) =>
      (await runMath({ action: 'solve', expr }, ctx)).text.includes(
        'there are more',
      )
    const periodic = [
      'F = m*g*sin(a); m = 2; g = 9.8; F = 5; b = pi/2 - a',
      'sin(x)=y; y=0.5; z=2x',
      'h = L*(1-cos(a)); L = 2; h = 0.1; s = L*a',
      'F = m*g*sin(a*pi/180); m = 2; g = 9.8; F = 5; b = 90 - a',
      'sin(x) = y; y = 0.3; z = x^2',
      // Answered right before the others were, and has to stay so.
      'n1*sin(a) = n2*sin(b); n1 = 1; n2 = 1.5; a = 0.5; d = 2*b',
      // Both unknowns in the sine move on.
      'sin(x+y) = c; c = 0.4; x = y',
    ]
    const once = [
      'x = v*t; v = 3e8; t = 1e-9; y = cos(k*x); k = 1e12',
      'F = m*g*sin(a); m = 2; g = 9.8; a = 0.3; b = pi/2 - a',
      'h = L*(1-cos(a)); L = 2; s = 0.64; s = L*a',
    ]
    const wrong: string[] = []
    for (const expr of periodic) if (!(await more(expr))) wrong.push(expr)
    for (const expr of once) if (await more(expr)) wrong.push(expr)
    expect(wrong).toEqual([])
  }, 60_000)

  it('does not keep an answer back to look for more solutions', async () => {
    // Solved in under a second; looking for more takes over half a minute.
    const solved = await runMath(
      { action: 'solve', expr: 'y*tan(x+y) = y; z = x*y' },
      ctx,
    )
    expect(solved.isError).toBeUndefined()
    expect(solved.text).toStartWith('x = ')
  }, 25_000)

  it('tells G from g', async () => {
    const constant = async (expr: string) =>
      (await runMath({ action: 'constant', expr }, ctx)).text
    expect(await constant('G')).toContain('Newtonian constant of gravitation')
    expect(await constant('g')).toContain('standard acceleration of gravity')
  }, 60_000)

  it('converts units and refuses mismatched dimensions', async () => {
    expect(
      (await runMath({ action: 'units', expr: '60 mph', to: 'm/s' }, ctx)).text,
    ).toContain('26.8224 m/s')
    expect(
      (await runMath({ action: 'units', expr: '100 degC', to: 'degF' }, ctx))
        .text,
    ).toContain('= 212 °F')
    const bad = await runMath({ action: 'units', expr: '5 kg', to: 'm' }, ctx)
    expect(bad.isError).toBe(true)
    expect(bad.text).toContain('dimensions differ')
  })

  it('reads degrees inside compound units as differences', async () => {
    const convert = async (expr: string, to: string) => {
      const { text } = await runMath({ action: 'units', expr, to }, ctx)
      return Number(/ = ([-+.\de]+)/.exec(text)?.[1])
    }
    expect(await convert('4.18 J/(g*degC)', 'J/(g*K)')).toBeCloseTo(4.18, 9)
    expect(
      await convert('2 kg * 4186 J/(kg*degC) * (80 degC - 20 degC)', 'kJ'),
    ).toBeCloseTo(502.32, 6)
    expect(
      await convert('2 kg * 4186 J/(kg*degC) * 60 degC', 'kJ'),
    ).toBeCloseTo(502.32, 6)
    expect(await convert('0.45 J/g/degC * 50 g * 30 K', 'J')).toBeCloseTo(
      675,
      6,
    )
    expect(await convert('1.8 / degF', '1/K')).toBeCloseTo(3.24, 9)
    // A temperature by itself, or times the gas constant, stays absolute.
    expect(await convert('25 degC', 'K')).toBeCloseTo(298.15, 9)
    expect(await convert('8.314 J/(mol*K) * 25 degC', 'J/mol')).toBeCloseTo(
      2478.8191,
      4,
    )
  }, 60_000)

  it('looks up CODATA constants', async () => {
    const result = await runMath({ action: 'constant', expr: 'N_A' }, ctx)
    expect(result.text).toContain(
      'Avogadro constant = 6.02214076e+23 mol^-1 (exact)',
    )
  })

  it('keeps very small results', async () => {
    const evaluate = async (expr: string) =>
      (await runMath({ action: 'evaluate', expr }, ctx)).text
    expect(await evaluate('1.6e-19 * 9.11e-31')).toMatch(/1\.45760*e-49/)
    expect(await evaluate('6.626e-34 * 1.05')).toMatch(/6\.95730*e-34/)
    expect(await evaluate('0.1 + 0.2')).toContain('3/10')
  }, 60_000)

  it('fits a calibration line and inverts it', async () => {
    const result = await runPlot(
      {
        action: 'fit',
        x: [0, 0.1, 0.2, 0.3, 0.4, 0.5],
        y: [0.002, 0.151, 0.298, 0.452, 0.603, 0.749],
        inverse: [0.375],
      },
      ctx,
    )
    expect(result.text).toMatch(/slope = 1\.498\d+ ± /)
    expect(result.text).toMatch(/R² = 0\.9999/)
    expect(result.text).toMatch(/y = 0\.375 → x = 0\.249\d+/)
    expect(result.images).toHaveLength(1)
  })

  it('fits a line through the origin', async () => {
    const result = await runPlot(
      {
        action: 'fit',
        x: [0, 1, 2, 3, 4],
        y: [0.1, 0.9, 2.1, 2.9, 4.1],
        through_origin: true,
      },
      ctx,
    )
    expect(result.text).toContain('Equation: y = 1.00667*x')
    expect(result.images).toHaveLength(1)
  }, 60_000)

  it('fits data whose best intercept is zero, with the right uncertainty', async () => {
    const fit = async (args: Record<string, unknown>) =>
      (await runPlot({ action: 'fit', plot: false, ...args }, ctx)).text
    expect(await fit({ x: [1, 2, 3, 4], y: [2, 4, 6, 8] })).toMatch(
      /slope = 2 ± [\s\S]*R² = 1\.000000/,
    )
    expect(
      await fit({
        x: [0, 1, 2, 3],
        y: [0, 1, 4, 9],
        model: 'polynomial',
      }),
    ).toMatch(/a2 = 1 ± /)
    // Textbook formula: 265 for the slope, 0.00725 for the intercept.
    const small = await fit({
      x: [1e-5, 2e-5, 3e-5, 4e-5],
      y: [0.12, 0.24, 0.37, 0.48],
    })
    expect(small).toContain('slope = 12100 ± 2.6e+02')
    expect(small).toMatch(/intercept = \S+ ± 0\.0072 /)
  }, 60_000)

  it('draws steep curves whole and breaks the line only at poles', async () => {
    // The first line after the axes in the SVG: M starts a piece, L goes on.
    const draw = async (expr: string, range?: [number, number]) => {
      const { text } = await runPlot(
        { action: 'function', functions: [expr], range, format: 'svg' },
        ctx,
      )
      const file = text.match(/plots\/function-\d+\.svg/)?.[0] ?? ''
      const svg = await Bun.file(
        join(sandboxWorkspacePath(ctx.conversationId), file),
      ).text()
      const line = svg.match(/<path d="([^"]*)" clip-path[^>]*#257de0/)?.[1]
      const points = [...(line ?? '').matchAll(/[ML] (\S+) (\S+)/g)]
      const width = points.map((point) => Number(point[1]))
      const height = points.map((point) => Number(point[2]))
      return {
        pieces: line?.match(/M/g)?.length,
        width: Math.max(...width) - Math.min(...width),
        height: Math.max(...height) - Math.min(...height),
      }
    }
    for (const [expr, range] of [
      ['exp(-x^2)'],
      ['exp(-20*x^2)'],
      ['exp(x)'],
      ['1/(1+exp(-5x))'],
      ['Max(0, x)', [-10, 5]],
      ['sin(x)/x'],
    ] as [string, [number, number]?][]) {
      const curve = await draw(expr, range)
      expect(curve.pieces).toBe(1)
      expect(curve.width).toBeGreaterThan(300)
      expect(curve.height).toBeGreaterThan(200)
      expect(curve.height).toBeLessThan(400)
    }
    expect((await draw('1/x')).pieces).toBe(2)
    expect((await draw('tan(x)')).pieces).toBe(7)
    expect((await draw('sign(x)')).pieces).toBe(2)
  }, 120_000)

  it('renders an equation with mathtext', async () => {
    const result = await runPlot(
      { action: 'equation', latex: '\\frac{a}{b}' },
      ctx,
    )
    expect(result.text).toMatch(/plots\/equation-\d+\.png/)
    expect(result.images).toHaveLength(1)
  })
})

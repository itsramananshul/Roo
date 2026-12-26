/**
 * Python sessions that are slow to start, never start, or are replaced.
 *
 * A stand-in for the managed Python (a shell script speaking the driver's
 * protocol) runs through the real python tool, so nothing is downloaded.
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import {
  existingKernel,
  PythonKernel,
  stopAllKernels,
} from '../../../src/tools/compute/kernel'
import {
  PYTHON_DIR_ENV,
  PYTHON_SPEC_ID,
  venvPython,
} from '../../../src/tools/compute/python-runtime'
import { runPython } from '../../../src/tools/compute/python-tool'
import { ensureSandboxWorkspace } from '../../../src/tools/sandbox/workspace'

/** The answer, or 'hung' when a call never comes back. */
const answer = async (work: ReturnType<typeof runPython>) =>
  Promise.race([
    work.then((result) => result.text),
    Bun.sleep(5_000).then(() => 'hung'),
  ])

describe.skipIf(process.platform === 'win32')('python sessions', () => {
  const saved = {
    ROO_DIR: process.env.ROO_DIR,
    [PYTHON_DIR_ENV]: process.env[PYTHON_DIR_ENV],
  }
  const conversationId = 'kernel-test'
  const ctx = { conversationId }
  let dir: string
  let python: string
  let workspace: string

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-kernel-'))
    process.env.ROO_DIR = join(dir, 'state')
    process.env[PYTHON_DIR_ENV] = join(dir, 'python')
    const envDir = join(dir, 'python', 'envs', PYTHON_SPEC_ID)
    python = venvPython(envDir)
    mkdirSync(dirname(python), { recursive: true })
    writeFileSync(
      join(envDir, 'roo-runtime.json'),
      JSON.stringify({ spec: PYTHON_SPEC_ID }),
    )
    // Runs in the workspace. A start hangs, dies or is slow when told to; the
    // code "loop" never finishes, and all other code answers 42.
    writeFileSync(
      python,
      `#!/bin/sh
echo start >> starts.log
[ -e hang-start ] && exec sleep 600
[ -e die-at-start ] && { echo 'no such library' >&2; exit 3; }
sleep 0.1
echo '{"ready":true,"python":"3"}' >&3
while read -r line; do
  printf '%s\\n' "$line" >> cells.log
  case "$line" in *loop*) exec sleep 600 ;; esac
  id=\${line#*:}
  echo "{\\"id\\":\${id%%,*},\\"stdout\\":\\"\\",\\"stderr\\":\\"\\",\\"result\\":\\"42\\",\\"figures\\":[]}" >&3
done
`,
      { mode: 0o755 },
    )
    workspace = await ensureSandboxWorkspace(conversationId)
  })

  afterEach(() => {
    stopAllKernels()
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    rmSync(dir, { recursive: true, force: true })
  })

  const tell = (name: string) => writeFileSync(join(workspace, name), '')
  const untell = (name: string) => rmSync(join(workspace, name))
  const logged = (name: string) =>
    existsSync(join(workspace, name))
      ? readFileSync(join(workspace, name), 'utf-8').trim().split('\n')
      : []
  const waitForStart = async () => {
    const deadline = Date.now() + 5_000
    while (logged('starts.log').length === 0 && Date.now() < deadline)
      await Bun.sleep(10)
  }

  it('starts one session for calls sent together', async () => {
    const [first, second] = await Promise.all([
      answer(runPython({ code: 'a' }, ctx)),
      answer(runPython({ code: 'b' }, ctx)),
    ])
    expect([first, second].filter((text) => /42/.test(text))).toHaveLength(1)
    expect(
      [first, second].filter((text) => /Still running/.test(text)),
    ).toHaveLength(1)
    expect(logged('starts.log')).toHaveLength(1)
    expect(await answer(runPython({ code: 'c' }, ctx))).toBe('Result:\n42')
    expect(logged('starts.log')).toHaveLength(1)
  })

  it('leaves its caches out when their folders lead outside', async () => {
    const outside = join(dir, 'outside')
    mkdirSync(outside)
    const shared = join(dir, 'python', 'mplconfig')
    mkdirSync(shared)
    writeFileSync(join(shared, 'fontlist-v1.json'), '{}')
    symlinkSync(outside, join(workspace, '.cache'))
    symlinkSync(join(outside, 'tmp'), join(workspace, '.tmp'))

    expect(await answer(runPython({ code: 'a' }, ctx))).toContain('42')
    expect(readdirSync(outside)).toEqual([])

    rmSync(join(workspace, '.cache'))
    expect(await answer(runPython({ code: 'b' }, ctx))).toContain('42')
    const copy = join(workspace, '.cache', 'matplotlib', 'fontlist-v1.json')
    expect(readFileSync(copy, 'utf-8')).toBe('{}')
  })

  it('ends a start that hangs on Stop, and the next call works', async () => {
    tell('hang-start')
    const stop = new AbortController()
    const stuck = answer(
      runPython({ code: 'stopped' }, { ...ctx, signal: stop.signal }),
    )
    await waitForStart()
    const kernel = existingKernel(conversationId)
    stop.abort()
    expect(await stuck).toContain('Stopped by the user')
    expect(kernel?.alive).toBe(false)
    untell('hang-start')
    expect(await answer(runPython({ code: 'next' }, ctx))).toContain('42')
    expect(logged('cells.log').join()).not.toContain('stopped')
  }, 20_000)

  it('answers every call within its budget while a start hangs', async () => {
    tell('hang-start')
    const budget = { ...ctx, callBudgetMs: 300 }
    expect(await answer(runPython({ code: 'a' }, budget))).toContain(
      'Still running',
    )
    expect(await answer(runPython({ code: 'b' }, budget))).toContain(
      'Still running',
    )
    expect(await answer(runPython({ action: 'wait' }, budget))).toContain(
      'Still running',
    )
    untell('hang-start')
    expect(await answer(runPython({ action: 'restart' }, ctx))).toContain(
      'Ended',
    )
    expect(await answer(runPython({ code: 'c' }, ctx))).toContain('42')
    expect(logged('cells.log')).toHaveLength(1)
  }, 30_000)

  it('collects code whose start outlived its call with wait', async () => {
    const budget = { ...ctx, callBudgetMs: 20 }
    expect(await answer(runPython({ code: 'a' }, budget))).toContain(
      'Still running',
    )
    expect(await answer(runPython({ action: 'wait' }, ctx))).toBe('Result:\n42')
  })

  it('keeps the session when a call was stopped before its code ran', async () => {
    await runPython({ code: 'a' }, ctx)
    const stopped = { ...ctx, signal: AbortSignal.abort() }
    expect(await answer(runPython({ code: 'late' }, stopped))).toContain(
      'Stopped by the user',
    )
    expect(await answer(runPython({ code: 'b' }, ctx))).toBe('Result:\n42')
    expect(logged('starts.log')).toHaveLength(1)
    expect(logged('cells.log').join()).not.toContain('late')
  })

  it('keeps the new session when the access mode changes while code runs', async () => {
    const old = answer(runPython({ code: 'loop' }, ctx))
    const deadline = Date.now() + 5_000
    while (logged('cells.log').length === 0 && Date.now() < deadline)
      await Bun.sleep(10)
    const full = { ...ctx, fullAccess: true }
    expect(await answer(runPython({ code: 'a' }, full))).toContain('42')
    expect(await old).toContain('killed by SIGKILL')
    expect(await answer(runPython({ code: 'b' }, full))).toBe('Result:\n42')
  })

  it('says why Python did not start, and the next call tries again', async () => {
    tell('die-at-start')
    const failed = await answer(runPython({ code: 'a' }, ctx))
    expect(failed).toContain('exit code 3')
    expect(failed).toContain('no such library')
    untell('die-at-start')
    expect(await answer(runPython({ code: 'a' }, ctx))).toBe('Result:\n42')
  })

  it('says why when the Python program cannot be started at all', async () => {
    const kernel = new PythonKernel({
      conversationId,
      workspace,
      runtime: {
        runtimeDir: dir,
        envDir: dir,
        python: join(dir, 'missing'),
        mplConfigDir: dir,
      },
      mplConfigDir: dir,
      fullAccess: false,
      confine: false,
    })
    const outcome = (async () => {
      kernel.start()
      await kernel.execute('a', workspace)
    })()
    await expect(outcome).rejects.toThrow('ENOENT')
    expect(kernel.alive).toBe(false)
  })
})

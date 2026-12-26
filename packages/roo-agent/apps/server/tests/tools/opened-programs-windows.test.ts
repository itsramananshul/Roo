import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname } from 'node:path'
import { createBashTool } from '../../src/tools/filesystem/bash'
import { runSandboxCommand } from '../../src/tools/sandbox/exec'
import { backgroundNote } from '../../src/tools/sandbox/operations'
import {
  buildWindowProgram,
  canBuildWindowProgram,
  WINDOW_PROGRAM,
} from '../__helpers__/window-program'

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

describe.if(canBuildWindowProgram)('a program opened for the user', () => {
  let program: string
  const opened: number[] = []
  beforeAll(() => {
    program = buildWindowProgram()
  })
  afterEach(async () => {
    for (const pid of opened.splice(0)) if (running(pid)) process.kill(pid)
    await Bun.sleep(100)
  })
  afterAll(() => {
    rmSync(dirname(program), { recursive: true, force: true })
  })

  const bash = async (command: string, timeout: number, stop?: AbortSignal) => {
    const started = Date.now()
    // biome-ignore lint/suspicious/noExplicitAny: test helper
    const result = await (createBashTool(tmpdir()) as any).execute(
      { command, timeout },
      { abortSignal: stop },
    )
    return { ...result, ms: Date.now() - started } as {
      text: string
      isError?: boolean
      ms: number
    }
  }
  /** The test window named in an answer, once it surely is still open. */
  const stillOpen = async (text: string) => {
    const pid = Number(
      new RegExp(`${WINDOW_PROGRAM} \\(process (\\d+)\\)`).exec(text)?.[1],
    )
    expect(pid).toBeGreaterThan(0)
    opened.push(pid)
    await Bun.sleep(700)
    expect(running(pid)).toBe(true)
  }

  it('does not hold up the answer and stays open', async () => {
    const result = await bash(`echo hi& start "" "${program}" 15`, 60)
    expect(result.ms).toBeLessThan(4_000)
    expect(result.isError).toBeUndefined()
    expect(result.text).toStartWith('hi')
    await stillOpen(result.text)
  }, 20_000)

  it('stays open when the time is up, unlike the helpers', async () => {
    const command = `start "" "${program}" 15& ping -n 12 127.0.0.1`
    const result = await bash(command, 1)
    expect(result.ms).toBeLessThan(2_500)
    expect(result.text).toContain('timed out')
    // ping is a helper: it is not named as open.
    expect(result.text).not.toContain('PING')
    await stillOpen(result.text)
  }, 20_000)

  it('stays open when the command waits for it', async () => {
    const result = await bash(`start /wait "" "${program}" 15`, 1)
    expect(result.text).toContain('timed out')
    await stillOpen(result.text)
  }, 20_000)

  it('stays open on Stop', async () => {
    const stop = new AbortController()
    const command = `start "" "${program}" 15& ping -n 12 127.0.0.1`
    const call = bash(command, 60, stop.signal)
    await Bun.sleep(500)
    stop.abort()
    const result = await call
    expect(result.ms).toBeLessThan(2_000)
    expect(result.text).toContain('stopped by the user')
    await stillOpen(result.text)
  }, 20_000)

  it('stays open when the program that started it takes it along', async () => {
    const script = `require('node:child_process').spawn(${JSON.stringify(program)},['15'],{stdio:'inherit'})`
    const command = `"${process.execPath}" -e "${script.replaceAll('"', "'").replaceAll('\\', '/')}"`
    const result = await bash(command, 2)
    await stillOpen(result.text)
  }, 20_000)

  it('is no process to stop for sandbox_exec', async () => {
    const { background } = await runSandboxCommand({
      command: `start "" "${program}" 15`,
      cwd: tmpdir(),
      confine: false,
    })
    if (!background) throw new Error('nothing reported')
    const note = backgroundNote(background)
    expect(note).not.toContain('To stop')
    await stillOpen(note)
  }, 20_000)
})

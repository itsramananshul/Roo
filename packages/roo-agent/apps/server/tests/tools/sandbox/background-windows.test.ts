import { describe, expect, it } from 'bun:test'
import { tmpdir } from 'node:os'
import {
  type BackgroundProcesses,
  runSandboxCommand,
} from '../../../src/tools/sandbox/exec'
import { backgroundNote } from '../../../src/tools/sandbox/operations'

const run = (command: string, signal?: AbortSignal) =>
  runSandboxCommand({ command, cwd: tmpdir(), confine: false, signal })

function running(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

function pidsOf(background: BackgroundProcesses | undefined): number[] {
  return background && 'pids' in background ? background.pids : []
}

describe.if(process.platform === 'win32')('left-over processes', () => {
  it('can be stopped with the command the agent is given', async () => {
    const { background } = await run('start /b ping -n 15 127.0.0.1')
    const [pid] = pidsOf(background)
    expect(pid).toBeNumber()
    const note = backgroundNote(background as BackgroundProcesses)
    const stop = /To stop them: (.+?)\. To keep/.exec(note)?.[1] as string
    expect(stop).not.toContain('taskkill')
    expect((await run(stop)).stderr).toBe('')
    expect(running(pid as number)).toBe(false)
  }, 30_000)

  it('are spared by that command when they started later', async () => {
    const { background } = await run('start /b ping -n 6 127.0.0.1')
    const [pid] = pidsOf(background)
    // As if the number had been given to a program started after the note.
    const note = backgroundNote({
      pids: [pid as number],
      startedBefore: 1n,
      opened: [],
    })
    const stop = /To stop them: (.+?)\. To keep/.exec(note)?.[1] as string
    await run(stop)
    expect(running(pid as number)).toBe(true)
  }, 30_000)

  it('end at once on Stop, although the shell has ended', async () => {
    const stop = new AbortController()
    const call = run('echo done& start /b ping -n 9 127.0.0.1', stop.signal)
    await Bun.sleep(400)
    const stopped = Date.now()
    stop.abort()
    const result = await call
    expect(Date.now() - stopped).toBeLessThan(1_000)
    expect(result.aborted).toBe(true)
    expect(result.stdout).toStartWith('done')
  }, 15_000)
})

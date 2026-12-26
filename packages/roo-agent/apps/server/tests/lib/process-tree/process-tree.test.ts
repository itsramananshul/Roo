import { describe, expect, it } from 'bun:test'
import {
  type SpawnedProgram,
  trackProcessTree,
} from '../../../src/lib/process-tree/process-tree'
import type {
  ProcessHandle,
  WindowsProcesses,
} from '../../../src/lib/process-tree/windows-processes'

interface FakeProcess {
  pid: number
  parentPid: number
  startedAt: bigint
  running: boolean
  handles: number
  name: string
  /** Shows a window. */
  window?: boolean
  /** Ends together with a program that started it. */
  job?: boolean
}

/**
 * Stands in for Windows, including its reuse of numbers: a number is free
 * again once its process has ended and nobody holds a handle to it.
 */
class FakeWindows implements WindowsProcesses {
  time = 100n
  readonly ended: string[] = []
  private readonly processes: FakeProcess[] = []
  private readonly open_ = new Map<number, FakeProcess>()
  private nextHandle = 1
  /** Whether Windows says which processes show a window. */
  windowsKnown = true
  /** Runs right after a process list was taken. */
  afterList = () => {}

  /** Names in capitals stand for programs built to show windows. */
  start(
    name: string,
    pid: number,
    parentPid = 4,
    more: Pick<FakeProcess, 'window' | 'job'> = {},
  ): FakeProcess {
    if (this.taken(pid)) throw new Error(`${pid} is still taken`)
    this.time += 10n
    const started = { startedAt: this.time, running: true, handles: 0 }
    const created = { name, pid, parentPid, ...started, ...more }
    this.processes.push(created)
    return created
  }
  taken(pid: number): boolean {
    return this.processes.some(
      (p) => p.pid === pid && (p.running || p.handles > 0),
    )
  }
  get openHandles(): number {
    return this.open_.size
  }

  open(pid: number) {
    const found = this.processes.find((p) => p.pid === pid && p.running)
    if (!found) return undefined
    found.handles++
    this.open_.set(this.nextHandle, found)
    return this.nextHandle++ as ProcessHandle
  }
  private at(handle: ProcessHandle): FakeProcess {
    const found = this.open_.get(handle)
    if (!found) throw new Error('closed handle')
    return found
  }
  startedAt(handle: ProcessHandle) {
    return this.at(handle).startedAt
  }
  now() {
    return this.time
  }
  list() {
    const entries = this.processes
      .filter((p) => p.running)
      .map(({ pid, parentPid }) => ({ pid, parentPid }))
    this.afterList()
    return entries
  }
  image(handle: ProcessHandle) {
    const { name } = this.at(handle)
    if (name === '?') return undefined
    return { name, console: name !== name.toUpperCase() }
  }
  withWindow() {
    if (!this.windowsKnown) return undefined
    const shown = this.processes.filter((p) => p.running && p.window)
    return new Set(shown.map((p) => p.pid))
  }
  inJob(handle: ProcessHandle) {
    return this.at(handle).job ?? false
  }
  running(handle: ProcessHandle) {
    return this.at(handle).running
  }
  terminate(handle: ProcessHandle) {
    this.at(handle).running = false
    this.ended.push(this.at(handle).name)
  }
  close(handle: ProcessHandle) {
    this.at(handle).handles--
    this.open_.delete(handle)
  }
}

function track(windows: FakeWindows, pid: number, kills: string[] = []) {
  const program: SpawnedProgram = {
    pid,
    kill: () => kills.push('program only'),
  }
  return trackProcessTree(program, {
    platform: 'win32',
    windows: () => windows,
  })
}

describe('process tree on Windows', () => {
  it('ends the program and everything below it, and nothing else', () => {
    const windows = new FakeWindows()
    windows.start('notepad', 50)
    windows.start('shell', 100)
    const tree = track(windows, 100)
    windows.start('npm', 101, 100)
    windows.start('node', 102, 101)
    windows.start('browser', 103, 50)
    tree.kill()
    expect(windows.ended).toEqual(['shell', 'npm', 'node'])
    tree.release()
    expect(windows.openHandles).toBe(0)
  })

  it('still ends the children after the program itself has ended', () => {
    const windows = new FakeWindows()
    const shell = windows.start('shell', 100)
    const tree = track(windows, 100)
    windows.start('ping', 101, 100)
    shell.running = false
    expect(tree.leftovers()?.pids).toEqual([101])
    tree.kill()
    expect(windows.ended).toEqual(['ping'])
  })

  it('keeps the number of an ended program from being given away', () => {
    const windows = new FakeWindows()
    const shell = windows.start('shell', 100)
    const tree = track(windows, 100)
    shell.running = false
    expect(windows.taken(100)).toBe(true)
    tree.release()
    expect(windows.taken(100)).toBe(false)
    // The user's own program has it now: a late Stop leaves it alone.
    windows.start('word', 100)
    windows.start('word helper', 101, 100)
    tree.kill()
    expect(windows.ended).toEqual([])
    expect(tree.leftovers()).toBeUndefined()
  })

  it('leaves a program whose parent had the same number earlier', () => {
    const windows = new FakeWindows()
    const old = windows.start('installer', 100)
    windows.start('word', 60, 100)
    old.running = false
    windows.start('shell', 100)
    const tree = track(windows, 100)
    tree.kill()
    expect(windows.ended).toEqual(['shell'])
  })

  it('leaves a program that took the number of a child meanwhile', () => {
    const windows = new FakeWindows()
    windows.start('shell', 100)
    const tree = track(windows, 100)
    const child = windows.start('ping', 101, 100)
    windows.afterList = () => {
      windows.afterList = () => {}
      child.running = false
      windows.start('word', 101)
    }
    tree.kill()
    expect(windows.ended).toEqual(['shell'])
  })

  it('also ends what was started while it was stopping', () => {
    const windows = new FakeWindows()
    windows.start('shell', 100)
    const tree = track(windows, 100)
    windows.afterList = () => {
      windows.afterList = () => {}
      windows.start('late', 101, 100)
    }
    tree.kill()
    expect(windows.ended).toEqual(['shell', 'late'])
  })

  describe('what was opened for the user', () => {
    function shellWith(...started: Array<[string, number, number?, object?]>) {
      const windows = new FakeWindows()
      const shell = windows.start('shell', 100)
      const tree = track(windows, 100)
      for (const [name, pid, parent = 100, more] of started) {
        windows.start(name, pid, parent, more)
      }
      return { windows, shell, tree }
    }

    it('stays open while the command and its helpers end', () => {
      const { windows, tree } = shellWith(
        ['ping', 101],
        ['WORD', 102, 100, { window: true }],
        ['WORD HELPER', 103, 102],
        ['word tool', 104, 102],
      )
      expect(tree.leftovers()).toMatchObject({
        pids: [101],
        opened: [{ name: 'WORD', pid: 102 }],
      })
      expect(tree.kill()).toEqual([{ name: 'WORD', pid: 102 }])
      expect(windows.ended).toEqual(['shell', 'ping'])
    })

    it('stays open too while it shows no window yet', () => {
      const { windows, tree } = shellWith(['WORD', 101])
      expect(tree.kill()).toHaveLength(1)
      expect(windows.ended).toEqual(['shell'])
    })

    it('can be a console program with a window of its own', () => {
      const { windows, tree } = shellWith(
        ['python', 101, 100, { window: true }],
        ['tool', 102, 101],
      )
      expect(tree.kill()).toEqual([{ name: 'python', pid: 101 }])
      expect(windows.ended).toEqual(['shell'])
    })

    it('is still found when what started it has ended', () => {
      const { windows, tree } = shellWith()
      const starter = windows.start('START', 101, 100)
      tree.leftovers()
      windows.start('WORD', 102, 101)
      starter.running = false
      expect(tree.kill()).toEqual([{ name: 'WORD', pid: 102 }])
      expect(windows.ended).toEqual(['shell'])
    })

    it('keeps the helper that would take it along', () => {
      const { windows, tree } = shellWith(
        ['node', 101],
        ['WORD', 102, 101, { window: true, job: true }],
        ['ping', 103, 101],
      )
      expect(tree.kill().map(({ name }) => name)).toEqual(['node', 'WORD'])
      expect(windows.ended).toEqual(['shell', 'ping'])
    })

    it('includes everything that cannot be told apart', () => {
      const unknown = shellWith(['?', 101], ['ping', 102])
      expect(unknown.tree.kill()).toEqual([{ name: 'a program', pid: 101 }])
      expect(unknown.windows.ended).toEqual(['shell', 'ping'])
      const blind = shellWith(['ping', 101])
      blind.windows.windowsKnown = false
      expect(blind.tree.kill()).toHaveLength(1)
      expect(blind.windows.ended).toEqual(['shell'])
    })

    it('does not count what Windows runs for a console', () => {
      const { windows, tree } = shellWith(['CONHOST.EXE', 101], ['ping', 102])
      expect(tree.leftovers()).toMatchObject({ pids: [102], opened: [] })
      expect(tree.kill()).toEqual([])
      expect(windows.ended).toEqual(['shell', 'ping'])
    })
  })

  it('falls back to the program itself when Windows cannot be asked', () => {
    const kills: string[] = []
    const tree = trackProcessTree(
      { pid: 100, kill: () => kills.push('program only') },
      {
        platform: 'win32',
        windows: () => {
          throw new Error('no kernel32')
        },
      },
    )
    tree.kill()
    tree.release()
    expect(kills).toEqual(['program only'])
  })
})

describe.if(process.platform === 'win32')('process tree, for real', () => {
  it('ends a leftover whose starter has ended', async () => {
    const shell = Bun.spawn(
      ['cmd.exe', '/d', '/s', '/c', '"start /b ping -n 20 127.0.0.1 >nul"'],
      { windowsVerbatimArguments: true, windowsHide: true },
    )
    const tree = trackProcessTree(shell)
    try {
      await shell.exited
      const pids = tree.leftovers()?.pids ?? []
      expect(pids).toHaveLength(1)
      tree.kill()
      await Bun.sleep(100)
      expect(tree.leftovers()?.pids).toEqual([])
      expect(() => process.kill(pids[0] ?? 0, 0)).toThrow()
    } finally {
      tree.kill()
      tree.release()
    }
  }, 15_000)
})

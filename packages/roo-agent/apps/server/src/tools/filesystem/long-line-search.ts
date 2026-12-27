import { dirname } from 'node:path'

/**
 * Lines longer than this are searched outside the server. A pattern such as
 * `const.*=.*require` needs minutes for the one long line of a minified file,
 * and nothing can interrupt a running regular expression, not even in a worker
 * thread: only a process of its own can be ended.
 */
export const LONG_LINE_LENGTH = 1000
/** Longest search of one file's long lines, in milliseconds. */
const FILE_TIMEOUT_MS = 10_000
/** A file that takes longer than this counts against the slow time. */
const SLOW_FILE_MS = 1_000
/** Time that all slow files of one search may take together. */
const SLOW_TOTAL_MS = 30_000

const HELPER_CODE = `process.on('message', ({ source, flags, lines }) => {
  const regex = new RegExp(source, flags)
  process.send(lines.map((line) => {
    regex.lastIndex = 0
    const match = regex.exec(line)
    return match ? match.index : -1
  }))
})`

interface Helper {
  process: Bun.Subprocess
  /** Gets null when the process ends. */
  onAnswer: (matches: number[] | null) => void
}

/** Tests the long lines of one search in a process that can be ended. */
export class LongLineSearch implements Disposable {
  private helper: Helper | null = null

  constructor(
    private readonly regex: RegExp,
    private readonly signal?: AbortSignal,
    private readonly fileTimeoutMs = FILE_TIMEOUT_MS,
    private slowTimeLeft = SLOW_TOTAL_MS,
  ) {}

  /** Match start index of each line, or -1; null when timed out or stopped. */
  async positions(lines: string[]): Promise<number[] | null> {
    if (this.slowTimeLeft <= 0 || this.signal?.aborted) return null
    const startedAt = performance.now()
    const helper = this.start()
    const answer = await new Promise<number[] | null>((done) => {
      const giveUp = () => finish(null)
      const timer = setTimeout(
        giveUp,
        Math.min(this.fileTimeoutMs, this.slowTimeLeft),
      )
      const finish = (matches: number[] | null) => {
        clearTimeout(timer)
        this.signal?.removeEventListener('abort', giveUp)
        done(matches)
      }
      helper.onAnswer = finish
      this.signal?.addEventListener('abort', giveUp, { once: true })
      const { source, flags } = this.regex
      helper.process.send({ source, flags, lines })
    })
    if (!answer) this[Symbol.dispose]()
    const took = performance.now() - startedAt
    // With little time left the timer ends a file before it counts as slow.
    if (!answer || took > SLOW_FILE_MS) this.slowTimeLeft -= took
    return answer
  }

  /** Which of `lines` match; null when that took too long or was stopped. */
  async test(lines: string[]): Promise<boolean[] | null> {
    const positions = await this.positions(lines)
    return positions === null ? null : positions.map((index) => index >= 0)
  }

  [Symbol.dispose](): void {
    this.helper?.process.kill('SIGKILL')
    this.helper = null
  }

  private start(): Helper {
    if (this.helper) return this.helper
    const { SystemRoot, TEMP } = process.env
    const helper: Helper = {
      onAnswer: () => {},
      process: Bun.spawn([process.execPath, '-e', HELPER_CODE], {
        // Lets the compiled server run the code above instead of itself. The
        // folder is ours, so no settings file of the workspace is loaded.
        env: { BUN_BE_BUN: '1', SystemRoot, TEMP },
        cwd: dirname(process.execPath),
        stdio: ['ignore', 'ignore', 'ignore'],
        windowsHide: true,
        ipc: (matches) => helper.onAnswer(matches as number[]),
      }),
    }
    this.helper = helper
    // Roo quitting in the middle of a search must not leave it running.
    const kill = () => helper.process.kill('SIGKILL')
    process.once('exit', kill)
    // Once per process, not per file: a handler added for each file would keep
    // the text of all files searched so far.
    void helper.process.exited.then(() => {
      process.off('exit', kill)
      if (this.helper === helper) this.helper = null
      helper.onAnswer(null)
    })
    return helper
  }
}

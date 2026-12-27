import { dirname } from 'node:path'

/** Longest search of one page, in milliseconds. */
const SEARCH_TIMEOUT_MS = 10_000
/**
 * The regex engine gives up on a line after many attempts and then says "no
 * match". A miss that took this long is therefore not trusted.
 */
const DOUBTFUL_MISS_MS = 200
/** Without a repeat, a pattern cannot take long. */
const HAS_REPEAT = /[*+?{]/

const HELPER_CODE = `process.on('message', async ({ source, flags, lines, alternate, limit }) => {
  const regex = new RegExp(source, flags)
  // Waiting a turn lets the message out before the next line blocks everything.
  const tell = (message) => {
    process.send(message)
    return new Promise((sent) => setImmediate(sent))
  }
  let found = 0
  let total = 0
  for (let index = 0; index < lines.length; index++) {
    const startedAt = performance.now()
    const hit = regex.test(lines[index]) || (alternate !== undefined && regex.test(alternate[index]))
    if (hit) {
      total++
      if (found < limit) {
        found++
        await tell({ match: index })
      }
    } else if (performance.now() - startedAt > ${DOUBTFUL_MISS_MS}) {
      await tell({ doubtful: index })
    }
  }
  await tell({ done: true, total })
})`

type HelperMessage = {
  match?: number
  doubtful?: number
  done?: boolean
  total?: number
}

export interface PageLineMatches {
  matches: string[]
  /** False when some lines could not be checked: a miss then proves nothing. */
  complete: boolean
  /** Every matching line, including those after `limit`. */
  total: number
}

/**
 * The first `limit` lines that match. A pattern with repeats runs in a process
 * of its own: some need minutes for one ordinary sentence, and nothing can
 * interrupt a running regular expression, not even in a worker thread.
 */
export async function searchPageLines(
  regex: RegExp,
  lines: string[],
  limit: number,
  options: {
    signal?: AbortSignal
    timeoutMs?: number
    /** Plain text of each line, tested as well as the rendered line. */
    alternate?: string[]
  } = {},
): Promise<PageLineMatches> {
  const { alternate } = options
  const hit = (line: string, index: number) =>
    regex.test(line) ||
    (alternate !== undefined && regex.test(alternate[index] as string))
  if (!HAS_REPEAT.test(regex.source)) {
    const all = lines.filter(hit)
    return {
      matches: all.slice(0, limit),
      complete: true,
      total: all.length,
    }
  }
  const { signal, timeoutMs = SEARCH_TIMEOUT_MS } = options
  if (signal?.aborted) return { matches: [], complete: false, total: 0 }

  const matches: string[] = []
  let doubtful = false
  let total = 0
  let finish = (_done: boolean) => {}
  const finished = new Promise<boolean>((resolve) => {
    finish = resolve
  })
  const { SystemRoot, TEMP } = process.env
  const helper = Bun.spawn([process.execPath, '-e', HELPER_CODE], {
    // Lets the compiled server run the code above instead of itself.
    env: { BUN_BE_BUN: '1', SystemRoot, TEMP },
    cwd: dirname(process.execPath),
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true,
    ipc: (message: HelperMessage) => {
      if (message.match !== undefined) {
        matches.push(lines[message.match] as string)
      }
      if (message.doubtful !== undefined) doubtful = true
      if (message.total !== undefined) total = message.total
      if (message.done) finish(true)
    },
  })
  const giveUp = () => finish(false)
  const kill = () => helper.kill('SIGKILL')
  const timer = setTimeout(giveUp, timeoutMs)
  signal?.addEventListener('abort', giveUp, { once: true })
  // Roo quitting in the middle of a search must not leave it running.
  process.once('exit', kill)
  void helper.exited.then(giveUp)
  try {
    helper.send({
      source: regex.source,
      flags: regex.flags,
      lines,
      ...(alternate && { alternate }),
      limit,
    })
    const done = await finished
    return { matches, complete: done && !doubtful, total }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', giveUp)
    process.off('exit', kill)
    kill()
  }
}

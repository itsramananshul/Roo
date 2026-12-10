import { describe, expect, it } from 'bun:test'
import { spawnHelper } from '../../../src/lib/transcription/local-transcription'

// Real processes: a stand-in helper written in sh. Stop must end the run
// whether the helper ignores SIGTERM or the signal was aborted before spawn.
const raceHang = <T>(work: Promise<T>, ms: number): Promise<T | 'hung'> =>
  Promise.race([work, Bun.sleep(ms).then(() => 'hung' as const)])

const marker = () => `64.${Math.floor(Math.random() * 1e6)}`
const survivors = (tag: string) =>
  Bun.spawnSync(['pgrep', '-f', tag]).stdout.toString().trim()

describe.if(process.platform !== 'win32')('spawnHelper stop', () => {
  it('kills a helper that ignores SIGTERM', async () => {
    const tag = marker()
    const controller = new AbortController()
    const lines: unknown[] = []
    try {
      const running = spawnHelper(
        '/bin/sh',
        [
          '-c',
          `trap '' TERM; echo '{"stage":"loading"}'; while :; do sleep ${tag}; done`,
        ],
        {
          signal: controller.signal,
          killGraceMs: 200,
          onLine: (line) => lines.push(line),
        },
      )
      await Bun.sleep(300)
      controller.abort()
      const run = await raceHang(running, 5_000)
      expect(run).not.toBe('hung')
      if (run === 'hung') return
      expect(run.exitCode).not.toBe(0)
      expect(lines).toEqual([{ stage: 'loading' }])
    } finally {
      Bun.spawnSync(['pkill', '-9', '-f', tag])
    }
  }, 15_000)

  it('stops at once when the signal is already aborted', async () => {
    const tag = marker()
    try {
      const run = await raceHang(
        spawnHelper('/bin/sh', ['-c', `exec sleep ${tag}`], {
          signal: AbortSignal.abort(),
        }),
        5_000,
      )
      expect(run).not.toBe('hung')
      await Bun.sleep(100)
      expect(survivors(`sleep ${tag}`)).toBe('')
    } finally {
      Bun.spawnSync(['pkill', '-9', '-f', tag])
    }
  }, 15_000)

  it('still returns every line of a helper that finishes', async () => {
    const run = await spawnHelper('/bin/sh', [
      '-c',
      `echo noise; echo '{"stage":"a"}'; printf '{"text":"done"}'`,
    ])
    expect(run.exitCode).toBe(0)
    expect(run.result).toEqual({ text: 'done' })
    expect(run.stdout).toContain('noise')
  })
})

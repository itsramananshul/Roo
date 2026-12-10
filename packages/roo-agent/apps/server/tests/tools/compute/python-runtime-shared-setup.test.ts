/**
 * The first-use Python setup is shared by every caller that asks while it
 * runs. It used to run on the first caller's abort signal: that caller's Stop
 * failed the setup for everyone, and a later caller could not stop waiting.
 *
 * Real processes: a stand-in uv (a shell script) that is slow to "download",
 * run through the real setup path (and its confinement on macOS).
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  ensurePythonRuntime,
  PYTHON_DIR_ENV,
  pythonSetupInProgress,
  UV_PATH_ENV,
} from '../../../src/tools/compute/python-runtime'

const raceHang = <T>(work: Promise<T>, ms: number): Promise<T | 'hung'> =>
  Promise.race([work, Bun.sleep(ms).then(() => 'hung' as const)])

const settled = <T>(work: Promise<T>) =>
  work.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error: String(error) }),
  )

describe.if(process.platform !== 'win32')('shared python setup', () => {
  let dir: string
  let runtimeDir: string
  let marker: string
  const saved = {
    python: process.env[PYTHON_DIR_ENV],
    uv: process.env[UV_PATH_ENV],
  }

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'roo-py-setup-'))
    runtimeDir = join(dir, 'python')
    marker = `65.${Math.floor(Math.random() * 1e6)}`
    const uv = join(dir, 'bin', 'uv')
    Bun.spawnSync(['mkdir', '-p', join(dir, 'bin')])
    // `uv python install` is the slow download; `uv venv` makes a python that
    // passes the import check. Each call is logged in the runtime dir (cwd).
    writeFileSync(
      uv,
      `#!/bin/sh
echo "$1" >> uv.log
case "$1" in
  python) sleep ${marker} & wait ;;
  venv) mkdir -p "$5/bin"; printf '#!/bin/sh\\nexit 0\\n' > "$5/bin/python"; chmod +x "$5/bin/python" ;;
esac
`,
    )
    chmodSync(uv, 0o755)
    process.env[PYTHON_DIR_ENV] = runtimeDir
    process.env[UV_PATH_ENV] = uv
  })

  afterEach(() => {
    Bun.spawnSync(['pkill', '-f', `sleep ${marker}`])
    process.env[PYTHON_DIR_ENV] = saved.python
    process.env[UV_PATH_ENV] = saved.uv
    if (saved.python === undefined) delete process.env[PYTHON_DIR_ENV]
    if (saved.uv === undefined) delete process.env[UV_PATH_ENV]
    rmSync(dir, { recursive: true, force: true })
  })

  const uvCalls = () => {
    try {
      return readFileSync(join(runtimeDir, 'uv.log'), 'utf8').trim().split('\n')
    } catch {
      return []
    }
  }
  const downloadRunning = () =>
    Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
      .stdout.toString()
      .trim() !== ''
  // The stand-in download ends when its sleep is killed. On a busy machine the
  // sleep may not have started yet; killing nothing would leave the setup
  // waiting out the whole sleep, so wait until it is running first.
  const finishDownload = async () => {
    const deadline = Date.now() + 10_000
    while (!downloadRunning() && Date.now() < deadline) await Bun.sleep(25)
    Bun.spawnSync(['pkill', '-f', `sleep ${marker}`])
  }

  it("a later caller's Stop ends only its own wait", async () => {
    const first = settled(ensurePythonRuntime(new AbortController().signal))
    const stop = new AbortController()
    const second = settled(ensurePythonRuntime(stop.signal))
    await Bun.sleep(300)
    stop.abort()
    const secondResult = await raceHang(second, 2_000)
    expect(secondResult).not.toBe('hung')
    expect(secondResult).toMatchObject({ ok: false })
    expect(String((secondResult as { error: string }).error)).toContain(
      'Stopped by the user',
    )
    expect(pythonSetupInProgress()).toBe(true)

    await finishDownload()
    const firstResult = await raceHang(first, 10_000)
    expect(firstResult).toMatchObject({ ok: true })
    expect(uvCalls().filter((call) => call === 'python')).toHaveLength(1)
  }, 20_000)

  it("the first caller's Stop does not fail the setup for the others", async () => {
    const stop = new AbortController()
    const first = settled(ensurePythonRuntime(stop.signal))
    const second = settled(ensurePythonRuntime())
    await Bun.sleep(300)
    stop.abort()
    expect(await raceHang(first, 2_000)).toMatchObject({ ok: false })

    await finishDownload()
    const secondResult = await raceHang(second, 10_000)
    expect(secondResult).toMatchObject({ ok: true })
    expect(
      (secondResult as { value: { setupNote?: string } }).value.setupNote,
    ).toContain('Set up Python')
  }, 20_000)

  it('stops the setup when every caller has stopped, and a new call starts over', async () => {
    const a = new AbortController()
    const b = new AbortController()
    const first = settled(ensurePythonRuntime(a.signal))
    const second = settled(ensurePythonRuntime(b.signal))
    await Bun.sleep(300)
    a.abort()
    b.abort()
    expect(await raceHang(first, 2_000)).toMatchObject({ ok: false })
    expect(await raceHang(second, 2_000)).toMatchObject({ ok: false })
    expect(pythonSetupInProgress()).toBe(false)
    // The download itself was stopped (its process group was killed).
    await Bun.sleep(500)
    const survivors = Bun.spawnSync(['pgrep', '-f', `sleep ${marker}`])
      .stdout.toString()
      .trim()
    expect(survivors).toBe('')

    const again = settled(ensurePythonRuntime())
    await Bun.sleep(300)
    await finishDownload()
    expect(await raceHang(again, 10_000)).toMatchObject({ ok: true })
    expect(uvCalls().filter((call) => call === 'python')).toHaveLength(2)
  }, 20_000)

  it('a setup stuck in another runtime folder neither blocks nor absorbs this one', async () => {
    // Folder A's download never finishes during this test.
    const stuckStop = new AbortController()
    const stuck = settled(ensurePythonRuntime(stuckStop.signal))
    await Bun.sleep(100)

    const otherMarker = `66.${Math.floor(Math.random() * 1e6)}`
    const otherUv = join(dir, 'bin', 'uv-b')
    writeFileSync(
      otherUv,
      readFileSync(process.env[UV_PATH_ENV] as string, 'utf8').replace(
        `sleep ${marker}`,
        `sleep ${otherMarker}`,
      ),
    )
    chmodSync(otherUv, 0o755)
    const otherDir = join(dir, 'python-b')
    process.env[PYTHON_DIR_ENV] = otherDir
    process.env[UV_PATH_ENV] = otherUv
    try {
      const other = settled(ensurePythonRuntime())
      const deadline = Date.now() + 10_000
      while (
        Bun.spawnSync(['pgrep', '-f', `sleep ${otherMarker}`])
          .stdout.toString()
          .trim() === '' &&
        Date.now() < deadline
      )
        await Bun.sleep(25)
      Bun.spawnSync(['pkill', '-f', `sleep ${otherMarker}`])
      const result = await raceHang(other, 10_000)
      expect(result).toMatchObject({ ok: true })
      expect(
        (result as { value: { runtimeDir: string } }).value.runtimeDir,
      ).toBe(otherDir)
    } finally {
      Bun.spawnSync(['pkill', '-f', `sleep ${otherMarker}`])
      process.env[PYTHON_DIR_ENV] = runtimeDir
      stuckStop.abort()
      await raceHang(stuck, 2_000)
    }
  }, 30_000)
})

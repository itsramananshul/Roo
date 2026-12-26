import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  type PythonRuntime,
  seedWorkspaceCaches,
} from '../../../src/tools/compute/python-runtime'

const CALLS = 5
const ROUNDS = 20

describe("a workspace's matplotlib cache", () => {
  // As large as a real font list: copies of small files never clashed.
  const fonts = JSON.stringify({ fonts: 'x'.repeat(500_000) })
  let dir: string
  let runtime: PythonRuntime

  beforeEach(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), 'workspace-caches-')))
    const mplConfigDir = join(dir, 'mplconfig')
    await mkdir(mplConfigDir)
    await writeFile(join(mplConfigDir, 'fontlist-v390.json'), fonts)
    runtime = {
      python: join(dir, 'python'),
      runtimeDir: dir,
      envDir: dir,
      mplConfigDir,
    }
  })
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true })
  })

  it('is complete for each of several first calls sent together', async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const workspace = join(dir, `chat-${round}`)
      await mkdir(workspace)
      const calls = Array.from({ length: CALLS }, async () => {
        const config = await seedWorkspaceCaches(workspace, runtime)
        return await readFile(join(config, 'fontlist-v390.json'), 'utf-8')
      })
      for (const seen of await Promise.all(calls)) {
        expect(seen === fonts).toBe(true)
      }
    }
  })

  it('is copied by a later call when the first one failed', async () => {
    const workspace = join(dir, 'chat')
    await writeFile(workspace, 'in the way')
    await expect(seedWorkspaceCaches(workspace, runtime)).rejects.toThrow()
    await rm(workspace)
    await mkdir(workspace)
    const config = await seedWorkspaceCaches(workspace, runtime)
    expect(
      (await readFile(join(config, 'fontlist-v390.json'), 'utf-8')) === fonts,
    ).toBe(true)
  })
})

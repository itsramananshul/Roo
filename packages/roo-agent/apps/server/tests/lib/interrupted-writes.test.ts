import { afterEach, describe, expect, it } from 'bun:test'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'

const KEEP_SAVING = resolve(import.meta.dir, '../__fixtures__/keep-saving.ts')
const FILES = [
  'klavis-api-key',
  'klavis-connected-apps.json',
  'server.json',
  join('site-apis', 'example.com.json'),
]

let dir: string
let child: ReturnType<typeof Bun.spawn> | undefined

afterEach(async () => {
  child?.kill('SIGKILL')
  await child?.exited
  rmSync(dir, { recursive: true, force: true })
})

/** What a file held at a moment the server could have been killed. */
function contentNow(file: string): string | null {
  try {
    return readFileSync(join(dir, file), 'utf8')
  } catch {
    // Windows refuses to open a file in the instant it is being replaced.
    return null
  }
}

function isWhole(file: string, content: string): boolean {
  if (!file.endsWith('.json')) return content === 'fake-key-for-a-test\n'
  try {
    JSON.parse(content)
    return true
  } catch {
    return false
  }
}

describe('the small files the server keeps', () => {
  // Windows stops the server at once, at any point of a save.
  it('are whole at every moment of a save', async () => {
    dir = mkdtempSync(join(tmpdir(), 'roo-interrupted-'))
    child = Bun.spawn([process.execPath, KEEP_SAVING, dir], {
      stdout: 'pipe',
      stderr: 'inherit',
      windowsHide: true,
    })
    await (child.stdout as ReadableStream<Uint8Array>).getReader().read()

    const cutShort = new Set<string>()
    const seen = new Set<string>()
    const end = Date.now() + 2_000
    while (Date.now() < end) {
      for (const file of FILES) {
        const content = contentNow(file)
        if (content === null) continue
        seen.add(file)
        if (!isWhole(file, content)) cutShort.add(file)
      }
    }
    expect([...cutShort]).toEqual([])
    expect([...seen].sort()).toEqual([...FILES].sort())
    // Reading a file never made a save fail, which ends the process.
    await Bun.sleep(300)
    expect(child.exitCode).toBeNull()
  })
})

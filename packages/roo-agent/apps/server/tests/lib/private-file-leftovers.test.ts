import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { removePrivateFileLeftovers } from '../../src/lib/private-file-leftovers'
import { writePrivateFile } from '../../src/lib/vault/secret-vault'

const KEEP_SAVING = resolve(import.meta.dir, '../__fixtures__/keep-saving.ts')
const HEX = '0123456789ab'
const STATE_ID = '123e4567-e89b-42d3-a456-426614174000'
/** Every file the helper writes, relative to Roo's data folder. */
const FILES = [
  'klavis-api-key',
  'klavis-connected-apps.json',
  'server.json',
  'action-ledger.json',
  'site-apis/example.com.json',
  'vault/vault.key',
  'vault/totp.json',
  `vault/storage-states/${STATE_ID}.json`,
]

let home: string
let dataDir: string
let children: ReturnType<typeof Bun.spawn>[] = []

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'roo-leftovers-'))
  dataDir = join(home, '.roo')
  mkdirSync(dataDir)
})

afterEach(async () => {
  for (const child of children) {
    child.kill('SIGKILL')
    await child.exited
  }
  children = []
  rmSync(home, { recursive: true, force: true })
})

function spawn(...args: string[]) {
  const child = Bun.spawn([process.execPath, ...args], {
    stdout: 'pipe',
    stderr: 'inherit',
    windowsHide: true,
  })
  children.push(child)
  return child
}

/** The process number of a server that is gone. */
async function deadPid(): Promise<number> {
  const child = spawn('-e', '')
  await child.exited
  return child.pid
}

function age(path: string, minutes = 60): void {
  const then = new Date(Date.now() - minutes * 60_000)
  utimesSync(path, then, then)
}

function put(path: string, minutes = 60): string {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, 'fake')
  age(path, minutes)
  return path
}

const temps = (dir: string) =>
  readdirSync(dir, { recursive: true })
    .map(String)
    .filter((name) => name.endsWith('.tmp'))

describe('removePrivateFileLeftovers', () => {
  it('removes the copies a killed server left beside its files', async () => {
    const pid = await deadPid()
    const real = FILES.map((file) => put(join(dataDir, file)))
    const left = FILES.map((file) =>
      put(join(dataDir, `${file}.${pid}.${HEX}.tmp`)),
    )
    await removePrivateFileLeftovers({ dataDir })
    expect(left.filter(existsSync)).toEqual([])
    expect(real.filter((path) => !existsSync(path))).toEqual([])
  })

  it('removes what really killing a server in a save leaves', async () => {
    let found: string[] = []
    for (let round = 0; round < 40 && found.length === 0; round++) {
      const child = spawn(KEEP_SAVING, dataDir)
      await (child.stdout as ReadableStream<Uint8Array>).getReader().read()
      await Bun.sleep(round % 10)
      child.kill('SIGKILL')
      await child.exited
      found = temps(dataDir)
    }
    expect(found.length).toBeGreaterThan(0)
    for (const name of found) age(join(dataDir, name))
    await removePrivateFileLeftovers({ dataDir })
    expect(temps(dataDir)).toEqual([])
    expect(readFileSync(join(dataDir, 'klavis-api-key'), 'utf8')).toBe(
      'fake-key-for-a-test\n',
    )
  }, 60_000)

  it('keeps the copy of a server that still runs, however old it is', async () => {
    const other = spawn('-e', 'setInterval(() => {}, 1000)')
    const kept = [other.pid, process.pid].map((pid) =>
      put(join(dataDir, `klavis-api-key.${pid}.${HEX}.tmp`), 60 * 24 * 30),
    )
    await removePrivateFileLeftovers({ dataDir })
    expect(kept.filter((path) => !existsSync(path))).toEqual([])
  })

  it('keeps a copy that is less than a minute old', async () => {
    const pid = await deadPid()
    const fresh = put(join(dataDir, `server.json.${pid}.${HEX}.tmp`), 0)
    const ahead = put(join(dataDir, `klavis-api-key.${pid}.${HEX}.tmp`), -60)
    await removePrivateFileLeftovers({ dataDir })
    expect([fresh, ahead].map(existsSync)).toEqual([true, true])
  })

  it('touches nothing else', async () => {
    const pid = await deadPid()
    const end = `${pid}.${HEX}.tmp`
    const kept = [
      // Another file's copy, and names that only look alike.
      `notes.txt.${end}`,
      `my-klavis-api-key.${end}`,
      `klavis-api-key.old.${end}`,
      `klavis-api-key.${HEX}.tmp`,
      `klavis-api-key.${pid}.${HEX}0.tmp`,
      `klavis-api-key.${pid}.${HEX.toUpperCase()}.tmp`,
      `klavis-api-key.${end}.bak`,
      'klavis-api-key.tmp',
      // The right name in the wrong folder.
      `site-apis/klavis-api-key.${end}`,
      `vault/server.json.${end}`,
      `sessions/klavis-api-key.${end}`,
      `site-apis/deeper/example.com.json.${end}`,
      `site-apis/Not A Site.json.${end}`,
      `vault/storage-states/not-an-id.json.${end}`,
      // The settings of other agents.
      `../.claude.json.tmp-${pid}-1`,
      `../.claude.json.${end}`,
      `../.claude/server.json.${end}`,
      `../.codex/server.json.${end}`,
      `../.config/opencode/server.json.${end}`,
    ].map((name) => put(join(dataDir, name)))
    const folder = join(dataDir, `server.json.${end}`)
    mkdirSync(folder)
    age(folder)
    await removePrivateFileLeftovers({ dataDir })
    expect([...kept, folder].filter((path) => !existsSync(path))).toEqual([])
  })

  it('goes on after a delete fails, and never throws', async () => {
    const pid = await deadPid()
    const stuck = put(join(dataDir, `klavis-api-key.${pid}.${HEX}.tmp`))
    const next = put(join(dataDir, `server.json.${pid}.${HEX}.tmp`))
    await removePrivateFileLeftovers({
      dataDir,
      remove: async (path) => {
        if (path === stuck) throw new Error('in use')
        await rm(path)
      },
    })
    expect([stuck, next].map(existsSync)).toEqual([true, false])
    await removePrivateFileLeftovers({ dataDir: join(home, 'missing') })
  })
})

describe('the temporary copy of a private file', () => {
  // Windows has no owner-only mode; there it takes the folder's rights.
  it.skipIf(process.platform === 'win32')(
    'is owner-only from the moment it exists',
    async () => {
      const umask = process.umask(0)
      try {
        const saving = writePrivateFile(
          join(dataDir, 'klavis-api-key'),
          Buffer.alloc(64 * 1024 * 1024),
        )
        const modes = new Set<number>()
        let done = false
        saving.finally(() => {
          done = true
        })
        while (!done) {
          for (const name of temps(dataDir)) {
            try {
              modes.add(statSync(join(dataDir, name)).mode & 0o777)
            } catch {}
          }
          await Bun.sleep(0)
        }
        await saving
        expect([...modes]).toEqual([0o600])
      } finally {
        process.umask(umask)
      }
    },
  )
})

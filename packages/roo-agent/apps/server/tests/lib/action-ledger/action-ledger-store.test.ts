import { afterEach, describe, expect, it } from 'bun:test'
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ACTION_LEDGER_TTL_MS } from '@roo/browser-mcp/tools/action-ledger'
import {
  actionLedgerPath,
  FileActionLedger,
  parseLedgerFile,
} from '../../../src/lib/action-ledger/action-ledger-store'

const dirs: string[] = []
const tempPath = () => {
  const dir = mkdtempSync(join(tmpdir(), 'roo-action-ledger-test-'))
  dirs.push(dir)
  return actionLedgerPath(dir)
}
afterEach(() => {
  for (const dir of dirs.splice(0))
    rmSync(dir, { recursive: true, force: true })
})

const note = (key: string, startedAt: number) => ({
  callerId: 'conversation:c1',
  key,
  label: 'Place order',
  site: 'https://shop.example',
  kind: 'click',
  startedAt,
})

describe('FileActionLedger', () => {
  it('writes a note to disk before the action and survives a restart', async () => {
    const path = tempPath()
    const ledger = new FileActionLedger(path)
    await ledger.start(note('k1', Date.now()))

    // The "started" note is on disk already: a crash right now keeps it.
    const onDisk = JSON.parse(readFileSync(path, 'utf-8'))
    expect(onDisk.version).toBe(1)
    expect(onDisk.entries).toHaveLength(1)
    expect(onDisk.entries[0]).toMatchObject({ key: 'k1', status: 'started' })
    expect(statSync(path).mode & 0o777).toBe(0o600)

    // A new process (a restart) reads it back.
    const restarted = new FileActionLedger(path)
    expect(await restarted.find('conversation:c1', 'k1')).toMatchObject({
      status: 'started',
      label: 'Place order',
    })

    await restarted.settle('conversation:c1', 'k1', 'done')
    const again = new FileActionLedger(path)
    expect(await again.find('conversation:c1', 'k1')).toMatchObject({
      status: 'done',
    })

    await again.discard('conversation:c1', 'k1')
    expect(
      await new FileActionLedger(path).find('conversation:c1', 'k1'),
    ).toBeUndefined()
    // Atomic writes leave no temp files behind.
    expect(
      readdirSync(join(path, '..')).filter((name) => name.endsWith('.tmp')),
    ).toEqual([])
  })

  it('drops notes older than the ledger lifetime', async () => {
    const path = tempPath()
    let now = 1_000_000
    const ledger = new FileActionLedger(path, { now: () => now })
    await ledger.start(note('old', now))
    await ledger.start(note('new', now + ACTION_LEDGER_TTL_MS - 10))

    now += ACTION_LEDGER_TTL_MS + 1
    const later = new FileActionLedger(path, { now: () => now })
    expect(await later.find('conversation:c1', 'old')).toBeUndefined()
    expect(await later.find('conversation:c1', 'new')).toBeDefined()
    // The next write leaves the expired note out of the file.
    await later.settle('conversation:c1', 'new', 'done')
    const keys = JSON.parse(readFileSync(path, 'utf-8')).entries.map(
      (entry: { key: string }) => entry.key,
    )
    expect(keys).toEqual(['new'])
  })

  it('starts empty from a corrupt file and sets it aside', async () => {
    const path = tempPath()
    writeFileSync(path, '{"version":1,"entries":[{"key":')
    const ledger = new FileActionLedger(path)
    expect(await ledger.find('conversation:c1', 'k1')).toBeUndefined()
    const names = readdirSync(join(path, '..'))
    expect(names.some((name) => name.includes('.corrupt-'))).toBe(true)

    // And it keeps working.
    await ledger.start(note('k1', Date.now()))
    expect(
      await new FileActionLedger(path).find('conversation:c1', 'k1'),
    ).toBeDefined()
  })

  it('keeps the valid notes of a file with a malformed one', () => {
    const good = { ...note('k1', 5), status: 'done', updatedAt: 5 }
    expect(
      parseLedgerFile(
        JSON.stringify({ version: 1, entries: [good, { key: 'bad' }] }),
      ),
    ).toEqual([good])
    expect(parseLedgerFile('[]')).toBeUndefined()
    expect(parseLedgerFile('not json')).toBeUndefined()
  })

  it('serializes concurrent writes so the last change wins', async () => {
    const path = tempPath()
    const ledger = new FileActionLedger(path)
    await Promise.all([
      ledger.start(note('a', Date.now())),
      ledger.start(note('b', Date.now())),
      ledger.start(note('c', Date.now())),
    ])
    await ledger.settle('conversation:c1', 'b', 'done')
    const restarted = new FileActionLedger(path)
    expect(await restarted.find('conversation:c1', 'a')).toBeDefined()
    expect(await restarted.find('conversation:c1', 'b')).toMatchObject({
      status: 'done',
    })
    expect(await restarted.find('conversation:c1', 'c')).toBeDefined()
  })
})

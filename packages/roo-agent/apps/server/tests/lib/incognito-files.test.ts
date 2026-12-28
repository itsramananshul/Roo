import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  incognitoOutputFolder,
  markIncognitoChat,
  removeIncognitoLeftovers,
} from '../../src/lib/incognito-files'

const previous = process.env.ROO_DIR
let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'roo-incognito-'))
  process.env.ROO_DIR = dir
})

afterEach(() => {
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(dir, { recursive: true, force: true })
})

function files(id: string) {
  const scratch = join(dir, 'sandbox', id)
  const outputs = join(dir, 'tool-output', incognitoOutputFolder(id))
  for (const folder of [scratch, outputs]) {
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'private.txt'), 'private')
  }
  return { scratch, outputs, mark: join(dir, 'incognito', `${id}.json`) }
}

const notSaved = async () => false

it('removes only what a marked chat left', async () => {
  const marked = files('left')
  await markIncognitoChat('left')
  const other = files('other')
  const shared = join(dir, 'tool-output', 'report.pdf')
  writeFileSync(shared, 'his')

  await removeIncognitoLeftovers(notSaved)

  expect(Object.values(marked).map((path) => existsSync(path))).toEqual([
    false,
    false,
    false,
  ])
  expect(existsSync(other.scratch) && existsSync(other.outputs)).toBe(true)
  expect(existsSync(shared)).toBe(true)
})

it('keeps the files of a chat that is saved by now', async () => {
  const { scratch, outputs, mark } = files('saved')
  await markIncognitoChat('saved')
  await removeIncognitoLeftovers(async (id) => id === 'saved')
  expect(existsSync(scratch) && existsSync(outputs)).toBe(true)
  expect(existsSync(mark)).toBe(false)
})

it('leaves everything when it cannot be told whether the chat is saved', async () => {
  const { scratch, mark } = files('unknown')
  await markIncognitoChat('unknown')
  await removeIncognitoLeftovers(async () => {
    throw new Error('database is locked')
  })
  expect(existsSync(scratch) && existsSync(mark)).toBe(true)
})

it('leaves a chat that is open in another server', async () => {
  const { scratch, mark } = files('open')
  await markIncognitoChat('open')
  const pid = process.ppid
  writeFileSync(mark, JSON.stringify({ conversationId: 'open', pid }))
  await removeIncognitoLeftovers(notSaved)
  expect(existsSync(scratch) && existsSync(mark)).toBe(true)
})

it('leaves a download of the user that is not moved yet', async () => {
  const { scratch, outputs, mark } = files('download')
  await markIncognitoChat('download')
  const note = join(outputs, 'arriving-1.json')
  writeFileSync(note, '{}')
  await removeIncognitoLeftovers(notSaved)
  expect(existsSync(scratch)).toBe(false)
  expect(existsSync(outputs) && existsSync(mark)).toBe(true)
  rmSync(note)
  await removeIncognitoLeftovers(notSaved)
  expect(existsSync(outputs) || existsSync(mark)).toBe(false)
})

it('follows no link and believes no mark with another name', async () => {
  const his = join(dir, 'his')
  mkdirSync(his)
  writeFileSync(join(his, 'photo.jpg'), 'his')
  const { outputs } = files('linked')
  rmSync(outputs, { recursive: true })
  symlinkSync(his, outputs)
  await markIncognitoChat('linked')
  const { scratch } = files('normal')
  writeFileSync(
    join(dir, 'incognito', 'made-up.json'),
    JSON.stringify({ conversationId: 'normal', pid: process.pid }),
  )
  await removeIncognitoLeftovers(notSaved)
  expect(readdirSync(his)).toEqual(['photo.jpg'])
  expect(existsSync(outputs)).toBe(false)
  expect(existsSync(scratch)).toBe(true)
})

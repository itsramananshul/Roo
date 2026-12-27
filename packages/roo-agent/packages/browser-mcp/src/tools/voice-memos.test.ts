import { Database } from 'bun:sqlite'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'bun:test'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { BrowserSession } from '@roo/browser-core/core/session'
import { setDocumentReadScope } from '../documents/read-policy'
import { audio } from './audio'
import { executeTool as executeToolRaw, type ToolResult } from './framework'
import {
  createBrowserOutputFileAccess,
  withBrowserOutputFileAccess,
} from './output-file'
import { encodeWav, setVideoSpeechTranscriber } from './video/audio'
import { translateTarget } from './video/call'
import { setAudioConverter } from './video/native'
import {
  FULL_DISK_ACCESS_URL,
  listVoiceMemos,
  mp4Duration,
  pickVoiceMemo,
  setSettingsOpener,
  setVoiceMemosDirs,
  VOICE_MEMOS_ACCESS_HELP,
  voiceMemoPath,
  voiceMemosAccessHelp,
  voiceMemosDirs,
} from './voice-memos'

const access = createBrowserOutputFileAccess()
const executeTool: typeof executeToolRaw = (...args) =>
  withBrowserOutputFileAccess(access, () => executeToolRaw(...args))
const session = {} as BrowserSession

let root: string
let library: string
const previous = process.env.ROO_DIR
const CORE_DATA_EPOCH = 978_307_200
const coreDate = (iso: string) => Date.parse(iso) / 1000 - CORE_DATA_EPOCH

/** A minimal M4A: ftyp + moov/mvhd (version 0) saying `seconds` long. */
function m4a(seconds: number): Buffer {
  const box = (type: string, body: Buffer) => {
    const head = Buffer.alloc(8)
    head.writeUInt32BE(8 + body.length, 0)
    head.write(type, 4, 'latin1')
    return Buffer.concat([head, body])
  }
  const mvhd = Buffer.alloc(100)
  mvhd.writeUInt32BE(1000, 12) // timescale
  mvhd.writeUInt32BE(Math.round(seconds * 1000), 16) // duration
  return Buffer.concat([
    box('ftyp', Buffer.from('M4A \0\0\0\0M4A isom', 'latin1')),
    box('moov', box('mvhd', mvhd)),
  ])
}

function textOf(result: ToolResult): string {
  return result.content
    .map((item) => ('text' in item ? item.text : ''))
    .join('\n')
}

beforeAll(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'voice-memos-')))
  setDocumentReadScope(access, {
    readOnly: false,
    workspaceDir: join(root, 'workspace'),
  })
  mkdirSync(join(root, 'workspace'))
  process.env.ROO_DIR = join(root, 'state')
  library = voiceMemosDirs(root)[0] as string
  mkdirSync(library, { recursive: true })
  writeFileSync(join(library, 'a.m4a'), m4a(12.5))
  writeFileSync(join(library, 'b.m4a'), m4a(70))
  writeFileSync(join(library, 'd.m4a'), m4a(4.5))
  const d = new Date('2026-12-03T10:00:00Z')
  utimesSync(join(library, 'd.m4a'), d, d)
  // The app's Core Data store, as the CloudRecording entity maps to SQLite.
  const db = new Database(join(library, 'CloudRecordings.db'))
  db.run(
    'CREATE TABLE ZCLOUDRECORDING (Z_PK INTEGER PRIMARY KEY, ZDATE TIMESTAMP, ZDURATION FLOAT, ZENCRYPTEDTITLE VARCHAR, ZCUSTOMLABEL VARCHAR, ZPATH VARCHAR)',
  )
  const insert = db.prepare(
    'INSERT INTO ZCLOUDRECORDING (ZDATE, ZDURATION, ZENCRYPTEDTITLE, ZCUSTOMLABEL, ZPATH) VALUES (?, ?, ?, ?, ?)',
  )
  insert.run(coreDate('2026-12-01T09:00:00Z'), 12.5, 'Groceries', null, 'a.m4a')
  insert.run(
    coreDate('2026-12-05T18:30:00Z'),
    70,
    null,
    'Lecture notes',
    'b.m4a',
  )
  insert.run(
    coreDate('2026-12-07T08:00:00Z'),
    30,
    'Only in iCloud',
    null,
    'c.m4a',
  )
  db.close()
})
afterAll(() => {
  setVoiceMemosDirs(undefined)
  if (previous === undefined) delete process.env.ROO_DIR
  else process.env.ROO_DIR = previous
  rmSync(root, { recursive: true, force: true })
})
afterEach(() => {
  setVoiceMemosDirs(undefined)
  setVideoSpeechTranscriber(undefined)
  setAudioConverter(undefined)
})

// Never open the real System Settings from tests.
setSettingsOpener(async () => false)

describe('voice memos', () => {
  it('lists memos newest first from the app store, read only', async () => {
    setVoiceMemosDirs([library])
    const before = readdirSync(library).sort()
    const dbStat = statSync(join(library, 'CloudRecordings.db'))
    const { memos, total, titles } = await listVoiceMemos(10)
    expect(total).toBe(4)
    expect(titles).toBe(true)
    expect(
      memos.map((m) => [
        m.title,
        m.date?.slice(0, 10),
        m.duration,
        m.inICloudOnly ?? false,
      ]),
    ).toEqual([
      ['Only in iCloud', '2026-12-07', 30, true],
      ['Lecture notes', '2026-12-05', 70, false],
      ['d', '2026-12-03', 4.5, false],
      ['Groceries', '2026-12-01', 12.5, false],
    ])
    // Nothing was written next to the store.
    expect(readdirSync(library).sort()).toEqual(before)
    expect(statSync(join(library, 'CloudRecordings.db')).mtimeMs).toBe(
      dbStat.mtimeMs,
    )
  })

  it('reads an M4A length from its movie header', async () => {
    expect(await mp4Duration(join(library, 'b.m4a'))).toBe(70)
  })

  it('transcribes a memo by number, and says when it is only in iCloud', async () => {
    setVoiceMemosDirs([library])
    const inputs: string[] = []
    setAudioConverter(async ({ input, output }) => {
      inputs.push(input)
      const pcm = Int16Array.from({ length: 32_000 }, (_, i) =>
        Math.round(Math.sin(i / 8) * 8000),
      )
      await writeFile(output, encodeWav(pcm, 16_000))
      return {
        path: output,
        duration: 2,
        sampleRate: 16_000,
        channels: 1,
        bytes: 64_044,
        sourceDuration: 70,
      }
    })
    setVideoSpeechTranscriber(async () => ({ text: 'buy milk' }))
    const latest = await executeTool(audio, { memo: 'latest' }, { session })
    expect(latest.isError).toBe(true)
    expect(textOf(latest)).toContain('only in iCloud')
    const second = await executeTool(audio, { memo: 2 }, { session })
    expect(second.isError).toBeFalsy()
    expect(inputs).toEqual([join(library, 'b.m4a')])
    expect(textOf(second)).toContain('read from the Voice Memos library')
    expect(textOf(second)).toContain('[00:00] buy milk')
    // The title stays out of the unfenced header.
    expect(textOf(second).split('UNTRUSTED')[0]).not.toContain('Lecture notes')
    // A path into the library works too, though it is not a document_read place.
    const byPath = await executeTool(
      audio,
      { path: join(library, 'a.m4a') },
      { session },
    )
    expect(byPath.isError).toBeFalsy()
    const listed = await executeTool(
      audio,
      { action: 'voice_memos', count: 2 },
      { session },
    )
    expect(textOf(listed)).toContain('4 voice memos')
    expect(textOf(listed)).toContain('2. Lecture notes')
    expect(textOf(listed)).not.toContain('Groceries')
  })

  it('transcribes a workspace file in a folder named VoiceMemos', async () => {
    const voiceFolder = join(root, 'workspace', 'VoiceMemos')
    const talksFolder = join(root, 'workspace', 'Talks')
    mkdirSync(voiceFolder, { recursive: true })
    mkdirSync(talksFolder, { recursive: true })
    const bytes = m4a(2)
    writeFileSync(join(voiceFolder, 'talk.m4a'), bytes)
    writeFileSync(join(talksFolder, 'talk.m4a'), bytes)
    setVoiceMemosDirs([join(root, 'no-library-here')])
    setAudioConverter(async ({ output }) => {
      const pcm = Int16Array.from({ length: 32_000 }, (_, i) =>
        Math.round(Math.sin(i / 8) * 8000),
      )
      await writeFile(output, encodeWav(pcm, 16_000))
      return {
        path: output,
        duration: 2,
        sampleRate: 16_000,
        channels: 1,
        bytes: 64_044,
        sourceDuration: 2,
      }
    })
    setVideoSpeechTranscriber(async () => ({ text: 'hello' }))
    for (const folder of [voiceFolder, talksFolder]) {
      const result = await executeTool(
        audio,
        { path: join(folder, 'talk.m4a') },
        { session },
      )
      expect(result.isError).toBeFalsy()
      expect(textOf(result)).toContain('hello')
    }
  })

  it('recognises a memo path when the library folder is a symlink', async () => {
    const linked = join(root, 'linked-library')
    symlinkSync(library, linked)
    setVoiceMemosDirs([linked])
    expect(await voiceMemoPath(join(library, 'a.m4a'))).toBe(
      join(library, 'a.m4a'),
    )
    expect(
      await voiceMemoPath(join(root, 'workspace', 'talk.m4a')),
    ).toBeUndefined()
  })

  it('still opens Full Disk Access for a refused library file path', async () => {
    const locked = join(root, 'locked-path', 'Recordings')
    mkdirSync(locked, { recursive: true })
    chmodSync(locked, 0o000)
    const opened: string[] = []
    setSettingsOpener(async (url) => {
      opened.push(url)
      return true
    })
    try {
      setVoiceMemosDirs([locked])
      setVideoSpeechTranscriber(async () => ({ text: 'hello' }))
      const result = await executeTool(
        audio,
        { path: join(locked, 'a.m4a') },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(opened).toEqual([FULL_DISK_ACCESS_URL])
    } finally {
      chmodSync(locked, 0o700)
      setSettingsOpener(async () => false)
    }
  })

  it('says what to allow when macOS refuses access', async () => {
    const locked = join(root, 'locked', 'Recordings')
    mkdirSync(locked, { recursive: true })
    chmodSync(locked, 0o000)
    try {
      setVoiceMemosDirs([locked])
      const result = await executeTool(
        audio,
        { action: 'voice_memos' },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain(
        'System Settings → Privacy & Security → Full Disk Access',
      )
    } finally {
      chmodSync(locked, 0o700)
    }
  })

  it('treats a folder hidden inside a refused container as denied', async () => {
    // macOS privacy protection: the container refuses listing and what is
    // inside it looks missing. An execute-only folder behaves the same way.
    const container = join(root, 'Group Containers', 'group.voice')
    mkdirSync(container, { recursive: true })
    chmodSync(container, 0o100)
    try {
      setVoiceMemosDirs([join(container, 'Recordings')])
      const result = await executeTool(
        audio,
        { action: 'voice_memos' },
        { session },
      )
      expect(result.isError).toBe(true)
      expect(textOf(result)).toContain('Privacy & Security')
    } finally {
      chmodSync(container, 0o700)
    }
  })

  it('leaves memos in Recently Deleted out of the list and fallback', async () => {
    const deletedLibrary = join(root, 'deleted-library')
    mkdirSync(deletedLibrary, { recursive: true })
    writeFileSync(join(deletedLibrary, 'kept.m4a'), m4a(10))
    writeFileSync(join(deletedLibrary, 'gone.m4a'), m4a(20))
    const db = new Database(join(deletedLibrary, 'CloudRecordings.db'))
    db.run(
      'CREATE TABLE ZCLOUDRECORDING (Z_PK INTEGER PRIMARY KEY, ZDATE TIMESTAMP, ZDURATION FLOAT, ZENCRYPTEDTITLE VARCHAR, ZCUSTOMLABEL VARCHAR, ZPATH VARCHAR, ZEVICTIONDATE TIMESTAMP)',
    )
    const insert = db.prepare(
      'INSERT INTO ZCLOUDRECORDING (ZDATE, ZDURATION, ZENCRYPTEDTITLE, ZPATH, ZEVICTIONDATE) VALUES (?, ?, ?, ?, ?)',
    )
    insert.run(
      coreDate('2026-12-01T09:00:00Z'),
      10,
      'Kept memo',
      'kept.m4a',
      null,
    )
    insert.run(
      coreDate('2026-12-09T09:00:00Z'),
      20,
      'Deleted by the user',
      'gone.m4a',
      coreDate('2026-12-10T09:00:00Z'),
    )
    db.close()
    setVoiceMemosDirs([deletedLibrary])
    const listed = await listVoiceMemos(10)
    expect(listed.memos.map((memo) => memo.title)).toEqual(['Kept memo'])
    const latest = await pickVoiceMemo('latest')
    expect(latest.title).toBe('Kept memo')
    expect(latest.path).toBe(join(deletedLibrary, 'kept.m4a'))
  })

  it('says when there is no library', async () => {
    setVoiceMemosDirs([join(root, 'nowhere')])
    const result = await executeTool(
      audio,
      { action: 'voice_memos' },
      { session },
    )
    expect(result.isError).toBe(true)
    expect(textOf(result)).toContain('No Voice Memos library')
  })
})

describe('translation target', () => {
  it('defaults to English and accepts tags and names', () => {
    expect(translateTarget(true)).toBe('en')
    expect(translateTarget('')).toBe('en')
    expect(translateTarget('English')).toBe('en')
    expect(translateTarget('en')).toBe('en')
    expect(translateTarget('es-MX')).toBe('es-MX')
    expect(translateTarget(false)).toBeUndefined()
    expect(translateTarget(undefined)).toBeUndefined()
    expect(() => translateTarget('in klingon please')).toThrow(
      'translate must be true (English)',
    )
  })
})

describe('voiceMemosAccessHelp', () => {
  it('opens Full Disk Access once and tells the agent it did', async () => {
    const opened: string[] = []
    setSettingsOpener(async (url) => {
      opened.push(url)
      return true
    })
    try {
      const first = await voiceMemosAccessHelp(1_000_000)
      const again = await voiceMemosAccessHelp(1_010_000)
      expect(opened).toEqual([FULL_DISK_ACCESS_URL])
      expect(first).toContain('Roo opened System Settings')
      expect(again).toContain('already open')
    } finally {
      setSettingsOpener(async () => false)
    }
  })

  it('falls back to instructions when Settings cannot be opened', async () => {
    setSettingsOpener(async () => false)
    expect(await voiceMemosAccessHelp(5_000_000)).toBe(VOICE_MEMOS_ACCESS_HELP)
  })
})

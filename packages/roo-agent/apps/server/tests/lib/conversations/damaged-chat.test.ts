/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import * as fs from 'node:fs'
import {
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { UIMessage } from 'ai'
import { DbConversationStore } from '../../../src/lib/conversations/conversation-store'
import { DbRunStateStore } from '../../../src/lib/conversations/run-state-store'
import { type DbHandle, openRooDatabase } from '../../../src/lib/db/client'
import { dismissNotice, readNotice } from '../../../src/lib/db/damaged/notice'

let folder: string
let handle: DbHandle
let store: DbConversationStore

beforeEach(async () => {
  folder = mkdtempSync(join(tmpdir(), 'roo-damaged-chat-'))
  handle = openRooDatabase({ dbPath: join(folder, 'roo.sqlite') })
  store = new DbConversationStore({ db: handle.db })
  for (const id of ['chat', 'other']) {
    await store.save({ id, messages: messages(id), targetType: 'browseros' })
  }
})
afterEach(() => {
  handle.sqlite.close()
  chmodSync(folder, 0o700)
  rmSync(folder, { recursive: true, force: true })
})

describe('a chat whose stored text is damaged', () => {
  it('goes on, and its old text is kept before Roo saves over it', async () => {
    const before = punchHole('chat')
    chmodSync(handle.path, 0o600)

    await store.save({
      id: 'chat',
      messages: [message('new', 'go on')],
      targetType: 'browseros',
    })

    // A save never drops a message it does not name.
    expect(ids(await store.get('chat'))).toEqual(['chat-0', 'chat-2', 'new'])
    const [name, ...more] = kept()
    expect(more).toEqual([])
    expect(name).toMatch(/^roo-damaged-chat-\d{4}-\d\d-\d\d-\d{6}\.txt$/)
    expect(readFileSync(join(folder, name))).toEqual(before)
    // Windows has no Unix file modes to keep.
    if (process.platform !== 'win32') {
      expect(statSync(join(folder, name)).mode & 0o777).toBe(0o600)
    }
    expect(readNotice(folder)).toMatchObject({
      kind: 'chat',
      keptFile: join(folder, name),
    })
  })

  it('is told when it is opened, and once however often that happens', async () => {
    punchHole('chat')
    await store.list()
    await store.search('chat', 5)
    expect(kept()).toEqual([])

    expect(ids(await store.get('chat'))).toEqual(['chat-0', 'chat-2'])
    const first = readNotice(folder)
    expect(first).toMatchObject({ kind: 'chat' })
    dismissNotice(folder, first?.id ?? '')

    await store.get('chat')
    await store.save({
      id: 'chat',
      messages: (await store.get('chat'))?.messages ?? [],
      targetType: 'browseros',
    })
    expect(kept()).toHaveLength(1)
    expect(readNotice(folder)).toBeNull()

    // Another damage of the same chat is a new one.
    punchHole('chat', 'chat-2')
    await store.get('chat')
    expect(kept()).toHaveLength(2)
    expect(readNotice(folder)).toMatchObject({ kind: 'chat' })
  })

  it('has a message of its own for each chat, the oldest first', async () => {
    punchHole('chat')
    punchHole('other')
    await store.get('other')
    const first = readNotice(folder)
    await Bun.sleep(2)
    await store.get('chat')
    expect(readNotice(folder)).toEqual(first)
    dismissNotice(folder, first?.id ?? '')
    const second = readNotice(folder)
    expect(second?.keptFile).not.toBe(first?.keptFile)
    dismissNotice(folder, second?.id ?? '')
    expect(readNotice(folder)).toBeNull()
  })

  // Windows folder permissions do not stop a file being made in it.
  it.skipIf(process.platform === 'win32')(
    'is not saved over when its old text can not be kept',
    async () => {
      const before = punchHole('chat')
      chmodSync(folder, 0o500)
      // Opening it still works; nothing is lost by that.
      expect(ids(await store.get('chat'))).toEqual(['chat-0', 'chat-2'])
      const save = store.save({
        id: 'chat',
        messages: [message('new', 'go on')],
        targetType: 'browseros',
      })
      await expect(save).rejects.toThrow()
      expect(storedText('chat')).toEqual(before)

      chmodSync(folder, 0o700)
      await store.save({
        id: 'chat',
        messages: [message('new', 'go on')],
        targetType: 'browseros',
      })
      expect(kept()).toHaveLength(1)
    },
  )

  it('leaves no empty file behind when the disk is full', async () => {
    const before = punchHole('chat')
    const { writeFileSync } = fs
    const write = spyOn(fs, 'writeFileSync').mockImplementation(((
      target: fs.PathOrFileDescriptor,
      _: unknown,
      options: fs.WriteFileOptions,
    ) => {
      // The file is made first, and then there is no room for what is in it.
      if (typeof target === 'string') writeFileSync(target, '', options)
      throw Object.assign(new Error('no space left'), { code: 'ENOSPC' })
    }) as typeof fs.writeFileSync)
    try {
      const save = store.save({
        id: 'chat',
        messages: [message('new', 'go on')],
        targetType: 'browseros',
      })
      await expect(save).rejects.toThrow('no space left')
      expect(write).toHaveBeenCalled()
    } finally {
      write.mockRestore()
    }
    expect(kept()).toEqual([])
    expect(storedText('chat')).toEqual(before)
  })

  it('is kept when a branch of it is made', async () => {
    const before = punchHole('chat')
    const result = await store.fork({
      sourceId: 'chat',
      messageId: 'chat-2',
      mode: 'through',
    })
    expect(result.ok && ids(result.conversation)).toEqual(['chat-0', 'chat-2'])
    expect(readFileSync(join(folder, kept()[0]))).toEqual(before)
    expect(storedText('chat')).toEqual(before)
  })

  it('stays as it is when only its model, its access or nothing changes', async () => {
    const before = punchHole('chat')
    await store.pin('chat', { modelId: 'model' })
    await store.setAccessMode('chat', 'manual')
    const imported = await store.insertIfAbsent({
      id: 'chat',
      messages: [],
      targetType: 'browseros',
    })
    expect(imported).toBeNull()
    expect(storedText('chat')).toEqual(before)
  })

  it('is kept without a message when only letters are damaged', async () => {
    const before = changeText('chat', (text) => {
      text[text.indexOf('says 1')] = 0xff
    })
    expect(ids(await store.get('chat'))).toEqual(['chat-0', 'chat-1', 'chat-2'])
    expect(readFileSync(join(folder, kept()[0]))).toEqual(before)
    expect(readNotice(folder)).toBeNull()
  })

  it('is one that is no list of messages any more', async () => {
    changeText('chat', (text) => {
      text.write('"rolX"', text.indexOf('"role"'))
    })
    expect(ids(await store.get('chat'))).toEqual(['chat-1', 'chat-2'])
    expect(kept()).toHaveLength(1)
  })

  it('is not one with a message of an older version', async () => {
    const old = { id: 'old', role: 'user', content: 'old words' }
    await store.save({
      id: 'chat',
      messages: [old as unknown as UIMessage],
      targetType: 'browseros',
    })
    expect(ids(await store.get('chat'))).toContain('old')
    expect(kept()).toEqual([])
    expect(readNotice(folder)).toBeNull()
  })

  it('keeps its whole messages of an older version too', async () => {
    const old = [
      { id: 'old-1', role: 'user', content: 'old words' },
      { id: 'old-2', role: 'assistant', parts: null, content: null },
    ] as unknown as UIMessage[]
    // What a tool gave back is no message, also when it has a role.
    const page = [
      { id: 'b', role: 'button', content: 'Send' },
      { id: 'c', role: 'user' },
    ]
    const broken = {
      id: 'broken',
      role: 'assistant',
      parts: [{ type: 'tool-page', toolCallId: 't', output: page }],
    } as unknown as UIMessage
    await store.save({
      id: 'mixed',
      messages: [...old, broken, message('new', 'new words')],
      targetType: 'browseros',
    })
    punchHole('mixed', 'broken')

    expect(ids(await store.get('mixed'))).toEqual(['old-1', 'old-2', 'new'])
    expect(kept()).toHaveLength(1)
  })

  it('is not one whose user wrote the character for unreadable text', async () => {
    await store.save({
      id: 'chat',
      messages: [message('a', 'what is \uFFFD?')],
      targetType: 'browseros',
    })
    await store.get('chat')
    expect(kept()).toEqual([])
  })
})

it('leaves a damaged record of a run as it is', async () => {
  const runs = new DbRunStateStore(handle.db)
  await runs.begin({
    conversationId: 'chat',
    runId: 'run',
    mode: 'native',
    userRequest: 'book a table',
    request: { message: 'book a table' },
    resumeCount: 0,
    startedAt: 1,
  })
  const stored = () =>
    handle.sqlite
      .query<{ request_json: string }, []>(
        'SELECT request_json FROM conversation_run_states',
      )
      .get()?.request_json
  handle.sqlite.exec(
    'UPDATE conversation_run_states SET request_json = substr(request_json, 3)',
  )
  const before = stored()
  await runs.updateProgress('chat', 'run', { saved: true, tabs: [] })
  expect(stored()).toBe(before)
})

function message(id: string, text: string): UIMessage {
  return { id, role: 'user', parts: [{ type: 'text', text }] }
}

function messages(chat: string): UIMessage[] {
  return [0, 1, 2].map((n) =>
    message(`${chat}-${n}`, `${chat} says ${n} words`),
  )
}

function ids(chat: { messages: UIMessage[] } | null): string[] {
  return (chat?.messages ?? []).map(({ id }) => id)
}

function kept(): string[] {
  return readdirSync(folder)
    .filter((name) => name.startsWith('roo-damaged-chat-'))
    .sort()
}

function storedText(id: string): Buffer {
  const row = handle.sqlite
    .query<{ text: Uint8Array }, [string]>(
      'SELECT CAST(messages AS BLOB) AS text FROM conversations WHERE id = ?',
    )
    .get(id)
  return Buffer.from(row?.text ?? [])
}

/** Changes the stored bytes behind Roo's back; returns what is stored then. */
function changeText(id: string, change: (text: Buffer) => void): Buffer {
  const text = storedText(id)
  change(text)
  handle.sqlite
    .query('UPDATE conversations SET messages = CAST(? AS TEXT) WHERE id = ?')
    .run(text, id)
  return storedText(id)
}

/** A damaged spot in one message, as a bad sector leaves it. */
function punchHole(id: string, inMessage = `${id}-1`): Buffer {
  return changeText(id, (text) => {
    const at = text.indexOf(inMessage)
    text.fill(0, at, at + 8)
  })
}

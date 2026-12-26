import { describe, expect, it } from 'bun:test'
import type { DatabaseNotice } from '@roo/shared/types/database-notice'
import { describeDatabaseNotice } from './database-notice'

const textOf = (notice: DatabaseNotice) => describeDatabaseNotice(notice).text

const notice = {
  kind: 'replaced' as const,
  id: 'a',
  keptFile: '/data/roo-damaged-2026-12-26-014530.sqlite',
  chats: 12,
  cutShort: 0,
  complete: true,
}

describe('describeDatabaseNotice', () => {
  it('says how many chats were brought over', () => {
    expect(textOf(notice)).toBe(
      'Roo started with a new file and brought over 12 chats.',
    )
    expect(textOf({ ...notice, chats: 1 })).toContain('brought over 1 chat.')
  })

  it('says what is missing', () => {
    expect(textOf({ ...notice, cutShort: 1, complete: false })).toBe(
      'Roo started with a new file and brought over 12 chats. 1 of them is missing some messages. Other things may be missing too.',
    )
  })

  it('says so when it cannot tell what is missing', () => {
    expect(textOf({ ...notice, complete: false })).toBe(
      'Roo started with a new file and brought over 12 chats. Some things may be missing.',
    )
  })

  it('does not hide that no chat was readable', () => {
    expect(textOf({ ...notice, chats: 0, complete: false })).toBe(
      'Roo started with a new file. No chats could be read from the old one.',
    )
  })

  it('names what is kept', () => {
    expect(describeDatabaseNotice(notice)).toMatchObject({
      title: "Roo's saved data was damaged",
      keptLabel: 'The old file is kept here:',
    })
    expect(
      describeDatabaseNotice({
        kind: 'chat',
        id: 'b',
        keptFile: '/data/roo-damaged-chat-2026-12-26-014530.txt',
      }),
    ).toEqual({
      title: 'Part of a chat was damaged',
      text: "Some messages can't be shown.",
      keptLabel: 'The old text is kept here:',
    })
  })
})

import { describe, expect, it } from 'bun:test'
import { describeDatabaseNotice } from './database-notice'

const notice = {
  id: 'a',
  keptFile: '/data/roo-damaged-2026-12-26-014530.sqlite',
  chats: 12,
  cutShort: 0,
  complete: true,
}

describe('describeDatabaseNotice', () => {
  it('says how many chats were brought over', () => {
    expect(describeDatabaseNotice(notice)).toBe(
      'Roo started with a new file and brought over 12 chats.',
    )
    expect(describeDatabaseNotice({ ...notice, chats: 1 })).toContain(
      'brought over 1 chat.',
    )
  })

  it('says what is missing', () => {
    expect(
      describeDatabaseNotice({ ...notice, cutShort: 1, complete: false }),
    ).toBe(
      'Roo started with a new file and brought over 12 chats. 1 of them is missing some messages. Other things may be missing too.',
    )
  })

  it('says so when it cannot tell what is missing', () => {
    expect(describeDatabaseNotice({ ...notice, complete: false })).toBe(
      'Roo started with a new file and brought over 12 chats. Some things may be missing.',
    )
  })

  it('does not hide that no chat was readable', () => {
    expect(
      describeDatabaseNotice({ ...notice, chats: 0, complete: false }),
    ).toBe(
      'Roo started with a new file. No chats could be read from the old one.',
    )
  })
})

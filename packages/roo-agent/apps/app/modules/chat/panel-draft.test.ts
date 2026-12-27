/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { resetServer } from './chat-session.test-harness'

const { movePanelDraft, readPanelDraft, removePanelDraft, writePanelDraft } =
  await import('@/lib/browser/panelDraftStorage')
const { PanelDraftKeeper } = await import('./panel-draft')

const chat = { conversationId: 'a', isRestoring: false, hasMessages: false }
const draft = {
  conversationId: 'a',
  isNew: false,
  text: 'half a thought',
  attachedTabIds: [7],
}

beforeEach(resetServer)

describe('a stored draft', () => {
  it('ends with its tab, and only there', async () => {
    await writePanelDraft(7, draft)
    await writePanelDraft(8, { ...draft, text: 'other' })
    await removePanelDraft(7)
    expect(await readPanelDraft(7)).toBeNull()
    expect((await readPanelDraft(8))?.text).toBe('other')
  })

  it('moves when the browser replaces its tab', async () => {
    await writePanelDraft(7, draft)
    await movePanelDraft(7, 9)
    expect(await readPanelDraft(7)).toBeNull()
    expect(await readPanelDraft(9)).toEqual(draft)
    await movePanelDraft(9, 9)
    expect(await readPanelDraft(9)).toEqual(draft)
    await movePanelDraft(7, 9)
    expect(await readPanelDraft(9)).toEqual(draft)
  })
})

describe('typing before the chat is open', () => {
  it('does not push out the draft that waits for it', async () => {
    await writePanelDraft(7, draft)
    const keeper = new PanelDraftKeeper('first')
    await keeper.load()
    const opening = { ...chat, conversationId: 'first', isRestoring: true }
    expect(keeper.take(opening)).toBeUndefined()
    keeper.keep(opening, 'z', [])
    expect((await readPanelDraft(7))?.text).toBe('half a thought')
    expect(keeper.take({ ...chat, hasMessages: true })).toEqual(draft)
    keeper.keep({ ...chat, hasMessages: true }, 'half a thought z', [])
    keeper.flush()
    expect((await readPanelDraft(7))?.text).toBe('half a thought z')
  })
})

describe('typing while another chat is opening', () => {
  it('is kept, as the old draft has no place there', async () => {
    await writePanelDraft(7, draft)
    await chrome.storage.session.set({
      'roo.side_panel.conversation_selections': { 7: 'other' },
    })
    const keeper = new PanelDraftKeeper('first')
    await keeper.load()
    const opening = { ...chat, conversationId: 'first', isRestoring: true }
    expect(keeper.take(opening)).toBeUndefined()
    keeper.keep(opening, 'z', [])
    keeper.flush()
    expect(await readPanelDraft(7)).toMatchObject({
      conversationId: 'other',
      text: 'z',
    })
  })
})

describe('writing the draft while typing', () => {
  const session = chrome.storage.session
  const { set } = session
  let written: string[]
  let finish: () => void
  beforeEach(() => {
    written = []
    session.set = (async (items: Record<string, typeof draft>) => {
      written.push(...Object.values(items).map((each) => each.text))
      await new Promise<void>((resolve) => {
        finish = resolve
      })
    }) as typeof set
  })
  afterEach(() => {
    session.set = set
  })

  it('leaves at once and never queues up', async () => {
    const keeper = new PanelDraftKeeper('a')
    await keeper.load()
    keeper.keep(chat, 'h', [])
    expect(written).toEqual(['h'])
    keeper.keep(chat, 'ha', [])
    keeper.keep(chat, 'hal', [])
    expect(written).toEqual(['h'])
    finish()
    await Bun.sleep(5)
    expect(written).toEqual(['h', 'hal'])
  })

  it('does not wait when the page goes away', async () => {
    const keeper = new PanelDraftKeeper('a')
    await keeper.load()
    keeper.keep(chat, 'h', [])
    keeper.keep(chat, 'ha', [])
    keeper.flush()
    expect(written).toEqual(['h', 'ha'])
  })

  it('writes nothing more once the message was sent', async () => {
    const keeper = new PanelDraftKeeper('a')
    await keeper.load()
    keeper.keep(chat, 'h', [])
    keeper.keep(chat, 'ha', [])
    keeper.keep(chat, '', [])
    finish()
    await Bun.sleep(5)
    keeper.flush()
    expect(written).toEqual(['h'])
  })
})

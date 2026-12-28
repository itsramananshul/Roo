import { afterEach, beforeEach, expect, it } from 'bun:test'
import {
  connected,
  holdReply,
  mountSession,
  resetServer,
  server,
} from '@/modules/chat/chat-session.test-harness'

const HOME_TAB = {
  id: 7,
  windowId: 1,
  url: 'chrome-extension://roo/app.html#/home',
  title: 'Roo',
} as chrome.tabs.Tab
const BANK_TAB = {
  id: 8,
  windowId: 1,
  url: 'https://bank.example/',
  title: 'Bank',
} as chrome.tabs.Tab
const originalQuery = chrome.tabs.query

beforeEach(async () => {
  await resetServer()
})

afterEach(() => {
  chrome.tabs.query = originalQuery
})

it('sends a held new tab message with the tab that was active when sent', async () => {
  let active: chrome.tabs.Tab = HOME_TAB
  chrome.tabs.query = (async () => [active]) as typeof chrome.tabs.query
  connected.loading = true
  const chat = await mountSession({ origin: 'newtab' })

  await chat.run((session) => session.sendMessage({ text: 'check this' }))
  expect(server.turns).toHaveLength(0)

  active = BANK_TAB
  connected.loading = false
  await chat.run((session) => session.setMemoryEnabled(false))
  await chat.settle()

  expect(server.turns).toHaveLength(1)
  expect(server.turns[0]?.browserContext?.activeTab).toMatchObject({
    id: HOME_TAB.id,
    url: HOME_TAB.url,
  })
  await chat.unmount()
})

it('says which tab a message typed during a run was sent from', async () => {
  let active: chrome.tabs.Tab = HOME_TAB
  chrome.tabs.query = (async () => [active]) as typeof chrome.tabs.query
  server.answer = holdReply
  const chat = await mountSession({ origin: 'newtab' })
  await chat.run((session) => session.sendMessage({ text: 'check this' }))

  await chat.run((session) => {
    session.steerMessage({ text: 'and this' })
    // The user goes to another tab right after.
    active = BANK_TAB
  })
  await chat.settle()
  expect(server.steered).toEqual(['and this'])
  expect(server.steeredFrom[0]).toMatchObject({
    windowId: 1,
    activeTab: { id: HOME_TAB.id, url: HOME_TAB.url },
  })

  // A tab that can't be read does not cost the user their message.
  chrome.tabs.query = async () => {
    throw new Error('no tab')
  }
  await chat.run((session) => session.steerMessage({ text: 'and that' }))
  await chat.settle()
  expect(server.steered).toEqual(['and this', 'and that'])
  expect(server.steeredFrom[1]).toBeUndefined()
  await chat.unmount()
})

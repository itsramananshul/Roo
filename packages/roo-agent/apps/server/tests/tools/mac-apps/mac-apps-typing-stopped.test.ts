/**
 * Typing can stop halfway: a Tab or new line in the text may move the focus
 * to a password field or an off-limits app. The reply then has to say what is
 * on the screen already. Runs the shipped script against made-up apps.
 */

import { describe, expect, it } from 'bun:test'
import {
  type MacAppsContext,
  macAppsInput,
  runMacApps,
} from '../../../src/tools/mac-apps/operations'
import { MacAppsSession } from '../../../src/tools/mac-apps/tree'
import { element, type FakeApp, fakeMac } from './fake-accessibility'

/** A login window with the focus in its user field; Tab goes to the password. */
function login(focus: 'user' | 'password' = 'user') {
  const user = element('AXTextField', 'User', [10, 40, 300, 20])
  const password = element('AXTextField', 'Password', [10, 80, 300, 20])
  password.subrole = 'AXSecureTextField'
  const front: FakeApp = {
    pid: 11,
    name: 'FakeApp',
    windows: [element('AXWindow', 'Login', [0, 0, 400, 400], [user, password])],
    focused: focus === 'user' ? user : password,
    tabMovesFocusTo: password,
    newLineOpens: 12,
  }
  const terminal: FakeApp = {
    pid: 12,
    name: 'Terminal',
    bundleId: 'com.apple.Terminal',
    windows: [element('AXWindow', 'zsh', [0, 0, 400, 400])],
  }
  const mac = fakeMac([front, terminal])
  const ctx: MacAppsContext = {
    conversationId: 'c1',
    userRequest: () => '',
    session: new MacAppsSession(),
    platform: 'darwin',
    run: async (req) => ({ ok: true, value: mac.run(req) }),
  }
  const type = (text: string) =>
    runMacApps(macAppsInput.parse({ action: 'type', text }), ctx)
  return { log: mac.log, type }
}

describe('typing that stops halfway', () => {
  it('says how much was typed before a Tab led to a password field', async () => {
    const { log, type } = login()
    const result = await type('made-up-user\tmade-up-word')
    expect(log).toEqual(['keystroke "made-up-user"', 'keystroke "\\t"'])
    expect(result.isError).toBe(true)
    expect(result.text).toContain('The first 13 of 25 characters')
    expect(result.text).toContain('that Tab included, were already typed')
    expect(result.text).toContain('password field')
    expect(result.text).not.toContain('Nothing was typed')
    expect(result.text).not.toContain('made-up')
  })

  it('says it too when a new line opened an off-limits app', async () => {
    const { log, type } = login()
    const result = await type('one\r\ntwo')
    expect(log).toEqual(['keystroke "one"', 'keystroke "\\n"'])
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Terminal is in front')
    expect(result.text).toContain('The first 5 of 8 characters')
    expect(result.text).toContain('that new line included')
    expect(result.text).not.toContain('Nothing was')
    expect(result.text).not.toContain('password')
  })

  it('still says nothing was typed when nothing was', async () => {
    const { log, type } = login('password')
    const result = await type('made-up-word\t')
    expect(log).toEqual([])
    expect(result.isError).toBe(true)
    expect(result.text).toContain('Nothing was typed')
  })

  it('reports text that ends with the Tab as typed', async () => {
    const { log, type } = login()
    const result = await type('made-up-user\t')
    expect(log).toEqual(['keystroke "made-up-user"', 'keystroke "\\t"'])
    expect(result.isError).toBeFalsy()
    expect(result.text).toContain('Typed "made-up-user\\t"')
  })
})

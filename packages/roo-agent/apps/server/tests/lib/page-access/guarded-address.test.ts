import { describe, expect, it } from 'bun:test'
import { guardedAddress } from '../../../src/lib/page-access/guarded-address'

const ROO = 'chrome-extension://iabchgbhjfnkjmbmhcncfjmjbdiomica'

describe('guardedAddress', () => {
  it("recognises Roo's own pages", () => {
    for (const url of [
      `${ROO}/app.html#/settings`,
      'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl/sidepanel.html',
      `view-source:${ROO}/app.html#/settings`,
      `blob:${ROO}/2f1c`,
      `${ROO}/app.html#/home/chat?q=x`,
      `${ROO}/app.html#/home/../settings`,
      `${ROO}/app.html#/home%2f..%2fsettings`,
      `${ROO}/app.html#/onboarding/ai`,
      `${ROO}/sidepanel.html#/home`,
      // The new tab page goes on to the settings without a new address.
      'chrome://newtab/#/settings/ai',
      'CHROME://NEWTAB/#/SETTINGS',
      'chrome:\\\\newtab\\#/settings',
      'chrome:newtab#/scheduled',
      'chrome-extension:%69abchgbhjfnkjmbmhcncfjmjbdiomica/app.html#/settings',
      '\u0001view-source:chrome://roo/settings',
      'chrome://new-tab-page/#/connect-apps',
      'about:newtab#/settings',
      'chrome://roo/settings',
      'about:roo/settings',
      'devtools://devtools/bundled/inspector.html?ws=127.0.0.1',
    ]) {
      expect(guardedAddress(url)?.kind, url).toBe('own-page')
    }
  })

  it('lets the agent look at the new tab page, but not change it', () => {
    for (const url of [
      'chrome://newtab',
      'chrome://newtab/',
      'chrome://newtab/#/home',
      'CHROME://NEWTAB/',
      'chrome:newtab',
      'chrome:\\\\newtab',
      'about:newtab',
      'chrome://new-tab-page/',
      'chrome://roo/home',
      `${ROO}/app.html`,
      `${ROO}/app.html#/`,
      `${ROO}/app.html#/home`,
      `${ROO}/app.html#/features`,
      'chrome-extension://ljjkjdepjbhlhpenddldhcilghgpbjhl/app.html#/home',
    ]) {
      expect(guardedAddress(url), url).toBeNull()
      expect(guardedAddress(url, 'change')?.kind, url).toBe('own-page')
    }
  })

  it('recognises files however the address is written', () => {
    for (const url of [
      'file:///etc/hosts',
      'FILE:/etc/hosts',
      ' file:///etc/hosts ',
      'fi\nle:///etc/hosts',
      'file://localhost/etc/hosts',
      'file:///etc/x/../hosts#top',
      'file:///etc/%68osts?x=1',
      'view-source:file:///etc/hosts',
      'view-source:view-source:file:///etc/hosts',
      'filesystem:file:///etc/hosts',
    ]) {
      const address = guardedAddress(url)
      expect(address?.kind, url).toBe('file')
      if (process.platform !== 'win32') {
        expect(address?.key, url).toBe('file:/etc/hosts')
      }
    }
    for (const url of [
      'C:\\Users\\me\\taxes.pdf',
      'c:/Users/me/taxes.pdf',
      '\\\\server\\share\\a.txt',
      'file://server/share/a.txt',
    ]) {
      expect(guardedAddress(url)?.kind, url).toBe('file')
    }
  })

  it('leaves every other address alone', () => {
    for (const url of [
      '',
      'about:blank',
      'about:srcdoc',
      'https://example.com/?next=file:///etc/hosts',
      'chrome://settings/',
      'chrome-extension://cjpalhdlnbpafiamejdnhcphjbkeiagm/dashboard.html',
      'data:text/html,hi',
      'blob:https://example.com/2f1c',
      'not an address',
    ]) {
      expect(guardedAddress(url), url).toBeNull()
    }
  })
})

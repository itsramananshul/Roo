/**
 * @license
 * Copyright 2026 Roo contributors
 * SPDX-License-Identifier: AGPL-3.0-or-later
 */

import { describe, expect, it } from 'bun:test'
import { Hono } from 'hono'
import { createDefaultBrowserRoutes } from '../../../src/api/routes/default-browser'
import {
  type CommandResult,
  DefaultBrowserService,
  isRooProgId,
  parseRegValue,
  windowsBrowserName,
} from '../../../src/lib/default-browser/default-browser-service'

const MAC_APP = '/Applications/Roo.app'
const INNER = `${MAC_APP}/Contents/Resources/Browser.app`

function fakeRun(answers: (args: string[]) => CommandResult) {
  const calls: Array<{ command: string; args: string[] }> = []
  return {
    calls,
    run: async (command: string, args: string[]) => {
      calls.push({ command, args })
      return answers(args)
    },
  }
}

const ok = (stdout: string): CommandResult => ({ code: 0, stdout, stderr: '' })

describe('DefaultBrowserService on macOS', () => {
  const env = { ROO_APP_BUNDLE_PATH: MAC_APP }
  const exists = (path: string) => path === INNER

  it('reports the current default browser by name', async () => {
    const { run } = fakeRun(() => ok('com.apple.Safari\tSafari\n'))
    const service = new DefaultBrowserService({
      platform: 'darwin',
      env,
      run,
      exists,
    })
    expect(await service.getStatus()).toEqual({
      supported: true,
      isDefault: false,
      currentBrowser: 'Safari',
      method: 'system-prompt',
    })
  })

  it('knows when Roo is already the default and does nothing', async () => {
    const { run, calls } = fakeRun(() => ok('com.roo.browser.navigator\tRoo\n'))
    const service = new DefaultBrowserService({
      platform: 'darwin',
      env,
      run,
      exists,
    })
    expect((await service.getStatus()).isDefault).toBe(true)
    expect(await service.makeDefault()).toEqual({ outcome: 'already-default' })
    // Only status reads: no request to change the default.
    expect(calls.every((call) => !call.args.includes(INNER))).toBe(true)
  })

  it('asks macOS to send links to the browser inside Roo.app', async () => {
    const { run, calls } = fakeRun(() => ok('com.apple.Safari\tSafari\n'))
    const service = new DefaultBrowserService({
      platform: 'darwin',
      env,
      run,
      exists,
    })
    expect(await service.makeDefault()).toEqual({ outcome: 'asked' })
    const set = calls.at(-1)
    expect(set?.command).toBe('/usr/bin/osascript')
    expect(set?.args.at(-1)).toBe(INNER)
    expect(set?.args.join(' ')).toContain("'https'")
  })

  it('is unsupported outside Roo.app (a development server)', async () => {
    const { run } = fakeRun(() => ok(''))
    const service = new DefaultBrowserService({
      platform: 'darwin',
      env: {},
      execPath: '/usr/local/bin/bun',
      run,
      exists: () => false,
    })
    const status = await service.getStatus()
    expect(status.supported).toBe(false)
    await expect(service.makeDefault()).rejects.toThrow(
      'Open Roo from the Roo app',
    )
  })
})

describe('DefaultBrowserService on Windows', () => {
  const installDir = 'C:\\Users\\me\\AppData\\Local\\Programs\\Roo'
  const env = { ROO_APP_INSTALL_DIR: installDir }
  const exists = () => true
  const registered = (progId: string | null) => (args: string[]) => {
    if (args.includes('HKCU\\Software\\RegisteredApplications')) {
      return ok(
        '\r\nHKEY_CURRENT_USER\\Software\\RegisteredApplications\r\n    Roo    REG_SZ    Software\\Clients\\StartMenuInternet\\Roo\\Capabilities\r\n',
      )
    }
    return progId === null
      ? { code: 1, stdout: '', stderr: 'ERROR: not found' }
      : ok(
          `\r\nHKEY_CURRENT_USER\\...\\UserChoice\r\n    ProgId    REG_SZ    ${progId}\r\n`,
        )
  }

  it('names the browser Windows uses now', async () => {
    const { run } = fakeRun(registered('MSEdgeHTM'))
    const service = new DefaultBrowserService({
      platform: 'win32',
      env,
      run,
      exists,
    })
    expect(await service.getStatus()).toEqual({
      supported: true,
      isDefault: false,
      currentBrowser: 'Microsoft Edge',
      method: 'system-settings',
    })
  })

  it('opens Settings on Roo’s page instead of changing the default itself', async () => {
    const { run } = fakeRun(registered('ChromeHTML'))
    const launched: Array<{ command: string; args: string[] }> = []
    const service = new DefaultBrowserService({
      platform: 'win32',
      env,
      run,
      exists,
      launch: (command, args) => launched.push({ command, args }),
    })
    expect(await service.makeDefault()).toEqual({ outcome: 'opened-settings' })
    expect(launched).toEqual([
      {
        command: 'explorer.exe',
        args: ['ms-settings:defaultapps?registeredAppUser=Roo'],
      },
    ])
  })
})

describe('Windows registration', () => {
  it('is unsupported until the installer registered Roo', async () => {
    const { run } = fakeRun(() => ({
      code: 1,
      stdout: '',
      stderr: 'not found',
    }))
    const service = new DefaultBrowserService({
      platform: 'win32',
      env: { ROO_APP_INSTALL_DIR: 'C:\\Roo' },
      run,
      exists: () => true,
    })
    expect((await service.getStatus()).supported).toBe(false)
  })

  it('counts Roo as the default when Windows uses its ProgID', async () => {
    const { run } = fakeRun((args) =>
      args.includes('HKCU\\Software\\RegisteredApplications')
        ? ok(
            '    Roo    REG_SZ    Software\\Clients\\StartMenuInternet\\Roo\\Capabilities\r\n',
          )
        : ok('    ProgId    REG_SZ    RooHTML\r\n'),
    )
    const service = new DefaultBrowserService({
      platform: 'win32',
      env: { ROO_APP_INSTALL_DIR: 'C:\\Roo' },
      run,
      exists: () => true,
    })
    expect(await service.getStatus()).toMatchObject({
      supported: true,
      isDefault: true,
    })
    expect(await service.makeDefault()).toEqual({ outcome: 'already-default' })
  })
})

describe('Windows registration per user and for all users', () => {
  const HKCU = 'HKCU\\Software\\RegisteredApplications'
  const HKLM = 'HKLM\\Software\\RegisteredApplications'
  // Answers like reg.exe; only the listed keys hold Roo's entry.
  const service = (keys: string[]) => {
    const { run, calls } = fakeRun((args) => {
      if (args.some((arg) => arg.endsWith('RegisteredApplications'))) {
        return keys.includes(args[1])
          ? ok(
              '    Roo    REG_SZ    Software\\Clients\\StartMenuInternet\\Roo\\Capabilities\r\n',
            )
          : { code: 1, stdout: '', stderr: 'ERROR: not found' }
      }
      return ok('    ProgId    REG_SZ    MSEdgeHTM\r\n')
    })
    const opened: string[] = []
    return {
      calls,
      opened,
      service: new DefaultBrowserService({
        platform: 'win32',
        env: { ROO_APP_INSTALL_DIR: 'C:\\Program Files\\Roo' },
        run,
        exists: () => true,
        launch: (command, args) => opened.push([command, ...args].join(' ')),
      }),
    }
  }

  const cases: Array<[string, string[], string]> = [
    ['only per user', [HKCU], 'registeredAppUser'],
    ['only for all users', [HKLM], 'registeredAppMachine'],
    ['both', [HKCU, HKLM], 'registeredAppUser'],
  ]
  for (const [name, keys, parameter] of cases) {
    it(`opens Roo's page when registered: ${name}`, async () => {
      const { service: roo, opened, calls } = service(keys)
      expect(await roo.getStatus()).toEqual({
        supported: true,
        isDefault: false,
        currentBrowser: 'Microsoft Edge',
        method: 'system-settings',
      })
      expect(await roo.makeDefault()).toEqual({ outcome: 'opened-settings' })
      expect(opened).toEqual([
        `explorer.exe ms-settings:defaultapps?${parameter}=Roo`,
      ])
      // It only ever reads the registry.
      expect(
        calls.every((c) => c.command === 'reg' && c.args[0] === 'query'),
      ).toBe(true)
    })
  }

  it('is unsupported and opens nothing when registered in neither', async () => {
    const { service: roo, opened, calls } = service([])
    expect((await roo.getStatus()).supported).toBe(false)
    await expect(roo.makeDefault()).rejects.toThrow('not registered')
    expect(opened).toEqual([])
    expect(calls.map((c) => c.args[1])).toContain(HKLM)
  })
})

describe('the browser Windows opens links with', () => {
  const ASSOCIATION =
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https'
  // Newer Windows 11 builds keep the choice in UserChoiceLatest\ProgId and
  // leave UserChoice at whatever it was before.
  const cases: Array<
    [string, { old?: string; latest?: string }, string | undefined, boolean]
  > = [
    ['only the old key', { old: 'RooHTML' }, 'Roo', true],
    ['only the new key', { latest: 'RooHTML' }, 'Roo', true],
    [
      'both, the new one naming Roo',
      { old: 'MSEdgeHTM', latest: 'RooHTML' },
      'Roo',
      true,
    ],
    [
      'both, the old one naming Roo',
      { old: 'RooHTML', latest: 'ChromeHTML' },
      'Google Chrome',
      false,
    ],
    ['neither', {}, undefined, false],
  ]
  for (const [name, keys, browser, isDefault] of cases) {
    it(`reads ${name}`, async () => {
      const values: Record<string, string | undefined> = {
        [`${ASSOCIATION}\\UserChoice`]: keys.old,
        [`${ASSOCIATION}\\UserChoiceLatest\\ProgId`]: keys.latest,
      }
      const { run, calls } = fakeRun((args) => {
        if (args[1] === 'HKCU\\Software\\RegisteredApplications') {
          return ok('    Roo    REG_SZ    Software\\Roo\\Capabilities\r\n')
        }
        const progId = values[args[1]]
        return progId
          ? ok(`    ProgId    REG_SZ    ${progId}\r\n`)
          : { code: 1, stdout: '', stderr: 'ERROR: not found' }
      })
      const status = await new DefaultBrowserService({
        platform: 'win32',
        env: { ROO_APP_INSTALL_DIR: 'C:\\Roo' },
        run,
        exists: () => true,
      }).getStatus()
      expect(status.currentBrowser).toBe(browser)
      expect(status.isDefault).toBe(isDefault)
      expect(
        calls.every((c) => c.command === 'reg' && c.args[0] === 'query'),
      ).toBe(true)
    })
  }
})

describe('other browsers on Windows', () => {
  const association =
    'HKCU\\Software\\Microsoft\\Windows\\Shell\\Associations\\UrlAssociations\\https\\UserChoice'
  function watched(progId: string, applicationName?: string) {
    const { run, calls } = fakeRun((args) => {
      if (args[1] === 'HKCU\\Software\\RegisteredApplications') {
        return ok('    Roo    REG_SZ    Software\\Roo\\Capabilities\r\n')
      }
      if (args[1] === association) {
        return ok(`    ProgId    REG_SZ    ${progId}\r\n`)
      }
      if (
        args[1] === `HKCR\\${progId}\\Application` &&
        applicationName !== undefined
      ) {
        return ok(`    ApplicationName    REG_SZ    ${applicationName}\r\n`)
      }
      return { code: 1, stdout: '', stderr: 'ERROR: not found' }
    })
    const service = new DefaultBrowserService({
      platform: 'win32',
      env: { ROO_APP_INSTALL_DIR: 'C:\\Roo' },
      run,
      exists: () => true,
    })
    const nameLookups = () =>
      calls.filter((call) => call.args[1] === `HKCR\\${progId}\\Application`)
        .length
    return { service, nameLookups }
  }
  const serviceFor = (progId: string, applicationName?: string) =>
    watched(progId, applicationName).service

  it('looks a name up once while the page keeps asking for the status', async () => {
    const named = watched('SomeBrowserHTML.X', 'Some Browser')
    for (let i = 0; i < 3; i++) {
      expect((await named.service.getStatus()).currentBrowser).toBe(
        'Some Browser',
      )
    }
    expect(named.nameLookups()).toBe(1)

    // A name that could not be read may be there the next time.
    const unnamed = watched('UnknownBrowserHTM')
    await unnamed.service.getStatus()
    await unnamed.service.getStatus()
    expect(unnamed.nameLookups()).toBe(2)
  })

  it('names Chrome Beta, Dev and Canary by their ProgIDs', async () => {
    for (const [progId, name] of [
      ['ChromeBHTML', 'Google Chrome Beta'],
      ['ChromeDHTML', 'Google Chrome Dev'],
      ['ChromeSSHTM.X', 'Google Chrome Canary'],
    ] as const) {
      expect((await serviceFor(progId).getStatus()).currentBrowser).toBe(name)
    }
  })

  it('reads another browser name where Windows registers it', async () => {
    const status = await serviceFor(
      'SomeBrowserHTML.X',
      'Some Browser',
    ).getStatus()
    expect(status.currentBrowser).toBe('Some Browser')
  })

  it('leaves the name out when it cannot be read', async () => {
    const status = await serviceFor('UnknownBrowserHTM').getStatus()
    expect(status.isDefault).toBe(false)
    expect(status.currentBrowser).toBeUndefined()
  })
})

describe('Windows registry helpers', () => {
  it('reads a value from reg query output', () => {
    const out =
      '\r\nHKEY_CURRENT_USER\\x\r\n    ProgId    REG_SZ    RooHTML\r\n    Hash    REG_SZ    abc\r\n'
    expect(parseRegValue(out, 'ProgId')).toBe('RooHTML')
    expect(parseRegValue(out, 'Missing')).toBeNull()
  })

  it('recognises Roo and other browsers', () => {
    expect(isRooProgId('RooHTML')).toBe(true)
    expect(isRooProgId('RooBrHTML.ABCDEF')).toBe(true)
    expect(isRooProgId('ChromeHTML')).toBe(false)
    expect(windowsBrowserName('FirefoxURL-308046B0AF4A39CB')).toBe('Firefox')
    expect(windowsBrowserName('SomethingElse')).toBe('SomethingElse')
  })
})

describe('default-browser routes', () => {
  it('reports status and refuses where Roo cannot be the default', async () => {
    const service = new DefaultBrowserService({ platform: 'linux' })
    const app = new Hono().route(
      '/default-browser',
      createDefaultBrowserRoutes({ service }),
    )
    const status = await app.request('/default-browser')
    expect(status.status).toBe(200)
    expect((await status.json()).supported).toBe(false)
    const make = await app.request('/default-browser', { method: 'POST' })
    expect(make.status).toBe(400)
  })
})

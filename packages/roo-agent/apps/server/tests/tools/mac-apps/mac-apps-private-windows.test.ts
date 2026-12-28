import { describe, expect, it } from 'bun:test'
import {
  type MacAppsInput,
  runMacApps,
} from '../../../src/tools/mac-apps/operations'
import type { ScriptOutcome } from '../../../src/tools/mac-apps/script'
import { MacAppsSession } from '../../../src/tools/mac-apps/tree'
import {
  element,
  type FakeApp,
  type FakeElement,
  fakeMac,
} from './fake-accessibility'

const SECRET = 'Secret gift - Roo'

function pageWindow(title: string, sheet?: FakeElement): FakeElement {
  const link = element('AXLink', `${title} link`, [20, 50, 100, 20])
  const made = element('AXWindow', title, [0, 0, 800, 600], [link])
  made.subrole = 'AXStandardWindow'
  if (sheet) {
    made.children.push(sheet)
    sheet.parent = made
  }
  return made
}

function desk(options: { sheet?: boolean; rooInFront?: boolean } = {}) {
  const save = element(
    'AXSheet',
    'Open file',
    [200, 100, 300, 200],
    [element('AXButton', 'Cancel', [220, 250, 60, 20])],
  )
  const dialog = element(
    'AXWindow',
    'Allow camera?',
    [600, 700, 200, 100],
    [element('AXButton', 'Allow', [620, 750, 60, 20])],
  )
  dialog.subrole = 'AXDialog'
  const secret = pageWindow(SECRET, options.sheet ? save : undefined)
  const roo: FakeApp = {
    pid: 7,
    name: 'Roo',
    bundleId: 'com.roo.browser.navigator',
    windows: [secret, dialog],
    menubar: element(
      'AXMenuBar',
      '',
      [0, 900, 800, 20],
      [element('AXMenuBarItem', SECRET, [10, 900, 40, 20])],
    ),
    focused: secret.children[0],
  }
  const notes: FakeApp = {
    pid: 8,
    name: 'Notes',
    windows: [
      element(
        'AXWindow',
        'Shopping',
        [1000, 0, 300, 300],
        [element('AXButton', 'New', [1010, 10, 40, 20])],
      ),
    ],
  }
  return { roo, apps: options.rooInFront ? [roo, notes] : [notes, roo] }
}

function setup(options: Parameters<typeof desk>[0] & { hides: boolean }) {
  const { apps, roo } = desk(options)
  const mac = fakeMac(apps, [
    { pid: 7, id: 1, bounds: { X: 0, Y: 0, Width: 800, Height: 600 } },
  ])
  const session = new MacAppsSession()
  const act = async (args: Partial<MacAppsInput>) => {
    const result = await runMacApps(args as MacAppsInput, {
      conversationId: 'chat',
      platform: 'darwin',
      session,
      userRequest: () => '',
      hidesPrivateWindow: async () => options.hides,
      run: async (req): Promise<ScriptOutcome> => {
        if (req.mode === 'check')
          return { ok: true, value: { screenCapture: true } }
        return { ok: true, value: mac.run(req) }
      },
      exec: async () => {
        throw new Error('nothing may be captured')
      },
    })
    return result.text
  }
  return { act, log: mac.log, roo }
}

const ROO = 'com.roo.browser.navigator'

describe('mac_apps while a private window of Roo is open', () => {
  it.each<Partial<MacAppsInput>>([
    { action: 'apps' },
    { action: 'tree', app: ROO },
    { action: 'tree', app: ROO, menus: true },
    { action: 'tree', app: ROO, window: 'Secret' },
    { action: 'click', x: 30, y: 60 },
    { action: 'click', x: 15, y: 905 },
    { action: 'scroll', x: 30, y: 60 },
    { action: 'type', app: ROO, text: 'hello' },
    { action: 'key', app: ROO, key: 'cmd+w' },
    { action: 'type', text: 'hello' },
    { action: 'menu', app: ROO, menu_path: 'Window > Minimize' },
    { action: 'screenshot', app: ROO, window: 'Secret' },
    { action: 'screenshot', whole_screen: true },
  ])('tells and does nothing there: %p', async (args) => {
    const { act, log } = setup({ hides: true, rooInFront: true })
    expect(await act(args)).not.toContain('Secret gift')
    expect(log).toEqual([])
  })

  it('still reaches what Roo asks in a dialog or a sheet', async () => {
    const { act, log } = setup({ hides: true, sheet: true })
    expect(await act({ action: 'apps' })).toContain('Allow camera?')
    const sheet = await act({ action: 'tree', app: ROO, window: 'Open file' })
    expect(sheet).toContain('"Cancel"')
    expect(sheet).not.toContain('Secret gift')
    const cancel = /\[(\w+)\]/.exec(
      sheet.split('\n').find((line) => line.includes('"Cancel"')) ?? '',
    )?.[1]
    expect(await act({ action: 'press', ref: cancel })).not.toContain('stale')
    expect(log).toContain('AXPress Cancel')
    expect(await act({ action: 'click', x: 630, y: 760 })).toContain('"Allow"')
  })

  it('types in a dialog of Roo', async () => {
    const { act, log, roo } = setup({ hides: true, rooInFront: true })
    const field = element('AXTextField', 'Name', [620, 720, 60, 20])
    field.pid = 7
    field.parent = roo.windows[1]
    roo.focused = field
    expect(await act({ action: 'type', text: 'hello' })).toContain('Typed')
    expect(log).toEqual(['keystroke "hello"'])
  })

  it('leaves other apps alone', async () => {
    const { act } = setup({ hides: true })
    expect(await act({ action: 'tree', app: 'Notes' })).toContain('"New"')
    expect(await act({ action: 'click', x: 1020, y: 20 })).toContain('"New"')
  })

  it('shows Roo as before when no private window is open', async () => {
    const { act } = setup({ hides: false, rooInFront: true })
    expect(await act({ action: 'tree', app: ROO, menus: true })).toContain(
      SECRET,
    )
    expect(await act({ action: 'click', x: 30, y: 60 })).toContain(SECRET)
  })
})
